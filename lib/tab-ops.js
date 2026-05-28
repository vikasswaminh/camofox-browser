/**
 * Single-shot tab operations. Used by /v1/render to perform the
 * create -> navigate -> snapshot -> close flow as one in-process call,
 * without going through the public /tabs HTTP routes.
 *
 * Designed to be engine-agnostic: takes a launched browser handle (from
 * lib/engine.js launchEngine) and runs one render against it.
 */

import { detectCaptcha } from './captcha-markers.js';
import { contextOptionsForEngine } from './engine.js';
import { extractStructuredData } from './structured-data.js';

/**
 * Run a single render attempt. Caller owns the browser; we own the context+page.
 *
 * @param {object} args
 * @param {import('playwright-core').Browser} args.browser
 * @param {string}  args.engine             'camoufox' | 'chromium'
 * @param {string}  args.url
 * @param {string}  args.waitUntil          'domcontentloaded' | 'load' | 'networkidle'
 * @param {number}  args.timeoutMs          Per-attempt timeout in ms
 * @param {object}  args.viewport           {width, height}
 * @param {boolean} args.captureHar         If true, record HAR to harPath
 * @param {string}  args.harPath            File path for HAR (only used if captureHar)
 * @param {string}  args.screenshotPath     File path for end-of-attempt screenshot (always captured)
 * @param {object|undefined} args.proxy     Already split {server, username, password}
 *
 * @returns {Promise<{
 *   outcome: string, statusCode: number|null, finalUrl: string,
 *   captchaDetected: boolean, htmlLength: number, html: string,
 *   harWritten: boolean, screenshotWritten: boolean,
 * }>}
 */
export async function renderOnce(args) {
  const {
    browser, engine, url, waitUntil, timeoutMs, viewport,
    captureHar, harPath, screenshotPath, proxy,
    extractStructured = false,
  } = args;

  const ctxOpts = contextOptionsForEngine({ engine, viewport, proxy });
  if (captureHar && harPath) {
    ctxOpts.recordHar = { path: harPath, content: 'omit' };
  }

  const context = await browser.newContext(ctxOpts);
  let page;
  let outcome = 'error';
  let statusCode = null;
  let finalUrl = url;
  let captchaDetected = false;
  let html = '';
  let screenshotWritten = false;
  let structured = null;
  let egressIp = null;

  try {
    page = await context.newPage();
    let resp;
    try {
      resp = await page.goto(url, { waitUntil, timeout: timeoutMs });
      statusCode = resp ? resp.status() : null;
      finalUrl = page.url();
      html = await page.content();
      const title = await page.title().catch(() => '');
      const bodySnippet = await page
        .evaluate(() => (document.body ? document.body.innerText.slice(0, 1200) : ''))
        .catch(() => '');
      captchaDetected = detectCaptcha(title, bodySnippet);
      outcome = classifyHttpOutcome(statusCode, captchaDetected);
      if (extractStructured) {
        try { structured = await extractStructuredData(page); } catch {}
      }
      // Probe egress IP via in-page fetch when proxy is set. ~200-500ms cost.
      // BD's test endpoint is free + fast and tells us what the target actually sees.
      // egressIp is probed server-side after this function returns (see v1-render.js).
      // In-page fetch was attempted first but blocked by CORS from the target origin.
    } catch (err) {
      outcome = classifyError(err);
    }

    if (screenshotPath) {
      try {
        // JPEG @ q80: ~5x smaller than PNG, indistinguishable for failure debugging
        await page.screenshot({ path: screenshotPath, type: 'jpeg', quality: 80, fullPage: false });
        screenshotWritten = true;
      } catch {
        // best effort
      }
    }
  } finally {
    await context.close().catch(() => {}); // flushes HAR
  }

  return {
    outcome,
    statusCode,
    finalUrl,
    captchaDetected,
    htmlLength: html.length,
    html,
    harWritten: !!captureHar,
    screenshotWritten,
    structured,
    egressIp,  // populated only when proxy was set; null on direct egress
  };
}

function classifyHttpOutcome(status, captcha) {
  if (captcha) return 'challenge';
  if (status === null || status === undefined) return 'error';
  if (status >= 200 && status < 300) return 'ok';
  if (status === 403) return '403';
  if (status === 451) return '451';
  if (status === 429) return '429';
  if (status === 408) return '408';
  if (status >= 500 && status < 600) return `5xx_${status}`;
  return `http_${status}`;
}

function classifyError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (msg.includes('timeout')) return 'timeout';
  if (msg.includes('err_name_not_resolved') || msg.includes('nxdomain') || msg.includes('name_not_resolved') || msg.includes('ns_error_unknown_host')) return 'nxdomain';
  if (msg.includes('connection_reset') || msg.includes('err_connection_reset') || msg.includes('ns_error_proxy')) return 'conn_reset';
  if (msg.includes('err_ssl_protocol_error') || msg.includes('ssl_version_or_cipher_mismatch') || msg.includes('err_cert_date_invalid')) return 'tls_handshake';
  if (msg.includes('sec_error_expired_certificate') || msg.includes('sec_error_expired_issuer_certificate')) return 'sec_error_expired_certificate';
  if (msg.includes('sec_error_unknown_issuer') || msg.includes('mozilla_pkix_error_self_signed_cert')) return 'sec_error_unknown_issuer';
  if (msg.includes('err_cert_authority_invalid') || msg.includes('err_cert_common_name_invalid') || msg.includes('err_cert_revoked')) return 'tls_permanent';
  // surface the raw error so qcrawl can debug long-tail
  return `error:${String(err?.message || err || '').slice(0, 200)}`;
}
