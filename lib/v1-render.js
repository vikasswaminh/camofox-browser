/**
 * /v1/render handler — qcrawl panel locked v1.1 contract.
 *
 * Reference: docs/internal/render-api-contract.md and QCRAWL_CONTRACT_REVIEW.md.
 *
 * Behavioral summary:
 *   - Bearer auth via accessKeyMiddleware (mounted upstream).
 *   - deny_unknown_fields -> 400 {"error":"unknown_field","field":"<name>"}.
 *   - Defaults: wait_until=load, timeout_seconds=30, viewport=1280x800, return=[html,status,final_url].
 *   - Retry orchestrator: 3 attempts, linear backoff 500ms/1500ms, total wall-clock budget.
 *   - Engine routing: Chromium attempt 1 -> Camoufox attempt 2+.
 *   - 403 escalation (Option B): Chromium 403 -> one Camoufox attempt -> stop regardless of outcome.
 *   - attempts[] empty on first-try success; otherwise contains every attempt.
 *   - Saturation gate -> 429 {"error":"render_queue_saturated"}.
 *   - egress_ip: boot-cached when no proxy; per-proxy probe otherwise.
 *   - captcha_detected always present.
 *   - HAR + screenshot retained on failure OR captcha OR upstream status>=400.
 */

import { randomUUID } from 'crypto';
import path from 'path';
import fs from 'fs/promises';

import { parseProxyUrl } from './engine.js';
import { leaseBrowser } from './browser-pool.js';
import { renderOnce } from './tab-ops.js';
import { htmlToMarkdown } from './markdown-extract.js';
import { extractStructuredData } from './structured-data.js';
import { probeEgressIp } from './egress-probe.js';
import {
  MAX_ATTEMPTS, VERDICT,
  engineForAttempt, classify, backoffBefore,
} from './engine-router.js';
import { SaturationError } from './v1-saturation.js';
import {
  bumpDomainSuccess, insertFailureArtifact,
} from './postgres.js';
import { queueRequest } from './log-queue.js';

// ─── Schema ─────────────────────────────────────────────────────────────────

const WAIT_UNTIL_VALID = new Set(['domcontentloaded', 'load', 'networkidle']);
const RETURN_FIELDS_VALID = new Set(['html', 'status', 'final_url', 'markdown', 'structured']);
const KNOWN_FIELDS = new Set([
  'url', 'wait_until', 'timeout_seconds', 'viewport', 'proxy_url', 'return',
]);
const QCRAWL_REQUEST_ID_MAX_CHARS = 128;

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_TIMEOUT_S = 30;
const DEFAULT_RETURN = ['html', 'status', 'final_url'];

class ContractError extends Error {
  constructor(status, body) {
    super(body.error);
    this.status = status;
    this.body = body;
  }
}

function validateRequest(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, { error: 'invalid_json' });
  }
  for (const k of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(k)) {
      throw new ContractError(400, { error: 'unknown_field', field: k });
    }
  }
  if (typeof raw.url !== 'string' || !raw.url) {
    throw new ContractError(400, { error: 'invalid_field', field: 'url' });
  }
  const wait = raw.wait_until ?? 'load';
  if (!WAIT_UNTIL_VALID.has(wait)) {
    throw new ContractError(400, { error: 'invalid_field', field: 'wait_until' });
  }
  const timeoutSeconds = raw.timeout_seconds ?? DEFAULT_TIMEOUT_S;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
    throw new ContractError(400, { error: 'invalid_field', field: 'timeout_seconds' });
  }
  const viewport = raw.viewport ?? DEFAULT_VIEWPORT;
  if (
    !viewport || typeof viewport !== 'object' ||
    !Number.isInteger(viewport.width) || !Number.isInteger(viewport.height) ||
    viewport.width < 100 || viewport.height < 100
  ) {
    throw new ContractError(400, { error: 'invalid_field', field: 'viewport' });
  }
  if (raw.proxy_url !== undefined && raw.proxy_url !== null && typeof raw.proxy_url !== 'string') {
    throw new ContractError(400, { error: 'invalid_field', field: 'proxy_url' });
  }
  const returnFields = raw.return ?? DEFAULT_RETURN;
  if (!Array.isArray(returnFields) || returnFields.length === 0 ||
      returnFields.some(f => !RETURN_FIELDS_VALID.has(f))) {
    throw new ContractError(400, { error: 'invalid_field', field: 'return' });
  }
  return {
    url: raw.url,
    waitUntil: wait,
    timeoutSeconds,
    viewport,
    proxyUrl: raw.proxy_url || null,
    returnFields,
  };
}

// ─── Egress IP cache ────────────────────────────────────────────────────────

const _egressByProxy = new Map(); // proxyUrl -> { ip, expiresAt }
const EGRESS_CACHE_TTL_MS = 60_000;
let _bootEgressIp = null;

export function setBootEgressIp(ip) { _bootEgressIp = ip; }

async function getEgressIp({ http, proxyUrl }) {
  if (!proxyUrl) return _bootEgressIp;
  const cached = _egressByProxy.get(proxyUrl);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.ip;
  // Probe via the proxy. We use Node fetch with proxy via HTTPS_PROXY env-style
  // would require an agent; for simplicity reuse Playwright on next render and
  // have it returned alongside outcome. For now we surface a per-probe call.
  let ip = null;
  try {
    const url = new URL(proxyUrl);
    const proxyAuth = url.username || url.password
      ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`
      : null;
    const proxyHost = url.hostname;
    const proxyPort = url.port;
    // Use http.request to issue a CONNECT to the proxy and fetch ipinfo.io.
    // Skipped here for brevity — relying on subsequent in-page probe.
    void proxyAuth; void proxyHost; void proxyPort;
  } catch {
    // ignored
  }
  _egressByProxy.set(proxyUrl, { ip, expiresAt: now + EGRESS_CACHE_TTL_MS });
  return ip;
}

// ─── Handler ────────────────────────────────────────────────────────────────

/**
 * Factory: returns an Express handler bound to deps.
 *
 * @param {object} deps
 * @param {import('./v1-saturation.js').SaturationGate} deps.gate
 * @param {object} deps.metrics   Prometheus client wrapper exposing onAttempt, onRequest, onCaptcha
 * @param {object} deps.artifactsRoot   Directory for HAR/PNG (e.g. /opt/qbrowser/artifacts)
 * @param {object} deps.log       Logger
 */
export function createRenderHandler({ gate, metrics, artifactsRoot, log }) {
  return async function v1Render(req, res) {
    const qcrawlRequestId = clampQcrawlRequestId(
      req.headers['qcrawl_request_id'] ?? req.headers['x-qcrawl-request-id']
    );

    let parsed;
    try {
      parsed = validateRequest(req.body);
    } catch (err) {
      if (err instanceof ContractError) return res.status(err.status).json(err.body);
      throw err;
    }

    // Saturation gate
    let release;
    try {
      release = await gate.acquire();
    } catch (err) {
      if (err instanceof SaturationError) {
        return res.status(429).json({ error: 'render_queue_saturated' });
      }
      throw err;
    }

    const started = Date.now();
    const budgetMs = parsed.timeoutSeconds * 1000;
    const attempts = [];
    let finalOutcome;
    let lastResult = null;
    let lastEngine = null;
    let escalated403 = false;
    const proxyDict = parseProxyUrl(parsed.proxyUrl);
    const domain = safeDomain(parsed.url);

    try {
      for (let n = 1; n <= MAX_ATTEMPTS; n++) {
        const bo = backoffBefore(n);
        const elapsed = Date.now() - started;
        if (elapsed + bo + 1000 > budgetMs) break;
        if (bo > 0) await sleep(bo);

        const remainingMs = budgetMs - (Date.now() - started);
        if (remainingMs < 1000) break;
        const engine = engineForAttempt(n);
        lastEngine = engine;
        const attemptId = randomUUID();
        const harPath = path.join(artifactsRoot, `${attemptId}.har`);
        const pngPath = path.join(artifactsRoot, `${attemptId}.jpg`); // JPEG; field name kept for back-compat

        const t0 = Date.now();
        let leased;
        try {
          leased = await leaseBrowser(engine);
        } catch (err) {
          const elapsedMs = Date.now() - t0;
          attempts.push({
            attempt: n, engine, status_code: null,
            error: `browser_lease:${String(err.message || err).slice(0, 200)}`,
            elapsed_ms: elapsedMs,
          });
          metrics?.onAttempt?.({ engine, outcome: 'browser_lease', elapsedMs });
          continue;
        }

        let attemptOut;
        try {
          attemptOut = await renderOnce({
            browser: leased.browser,
            engine,
            url: parsed.url,
            waitUntil: parsed.waitUntil,
            timeoutMs: Math.min(remainingMs, budgetMs),
            viewport: parsed.viewport,
            captureHar: true,
            harPath,
            screenshotPath: pngPath,
            proxy: proxyDict,
            extractStructured: parsed.returnFields.includes('structured'),
          });
        } catch (err) {
          // Browser likely dead — mark for recycle
          leased.markBad();
          throw err;
        } finally {
          await leased.release().catch(() => {});
        }

        const elapsedMs = Date.now() - t0;
        const entry = {
          attempt: n,
          engine,
          status_code: attemptOut.statusCode,
          error: attemptOut.outcome,
          elapsed_ms: elapsedMs,
        };
        attempts.push(entry);
        attemptOut._attemptId = attemptId;
        attemptOut._harPath = harPath;
        attemptOut._screenshotPath = pngPath;
        lastResult = attemptOut;
        metrics?.onAttempt?.({ engine, outcome: attemptOut.outcome, elapsedMs });

        const verdict = classify(attemptOut.outcome, attemptOut.statusCode, engine, n);
        finalOutcome = verdict;

        if (verdict === VERDICT.OK || verdict === VERDICT.PERMANENT) break;
        if (verdict === VERDICT.ESCALATE_403) {
          if (escalated403) break; // safety: only escalate once
          escalated403 = true;
          continue; // attempt 2 = camoufox by engineForAttempt()
        }
        // transient
        if (escalated403) break; // Option B: one Camoufox try, no more retries after 403 escalation
        if (n === MAX_ATTEMPTS) break;
        // else: loop continues
      }
    } finally {
      release();
    }

    // Build response
    const renderTimeMs = Date.now() - started;
    const ok = lastResult?.outcome === 'ok';
    const statusCode = lastResult?.statusCode ?? null;
    const captchaDetected = !!lastResult?.captchaDetected;
    const html = lastResult?.html ?? '';
    const finalUrl = lastResult?.finalUrl ?? parsed.url;
    const proxyUsed = !!parsed.proxyUrl;
    // Egress IP: server-side undici probe through the same proxy when proxy is set
    // (60s cache per proxy_url). Falls back to boot egress IP on probe failure or
    // when no proxy is in use.
    let egressIp = _bootEgressIp ?? null;
    if (parsed.proxyUrl) {
      const probed = await probeEgressIp(parsed.proxyUrl);
      if (probed) egressIp = probed;
    }

    // attempts[] empty on first-try success
    const surfaceAttempts = (attempts.length === 1 && attempts[0].error === 'ok') ? [] : attempts;

    const responseBody = buildResponse({
      returnFields: parsed.returnFields,
      html, statusCode, finalUrl,
      renderTimeMs, egressIp, proxyUsed,
      attempts: surfaceAttempts,
      captchaDetected,
      structured: lastResult?.structured,
    });

    // Persist (best-effort; never fail the response on DB)
    const keepArtifacts =
      !ok || captchaDetected || (typeof statusCode === 'number' && statusCode >= 400);
    const requestIdPromise = queueRequest({
      url: parsed.url,
      domain,
      proxyPresent: proxyUsed,
      totalRenderTimeMs: renderTimeMs,
      statusCode,
      captchaDetected,
      ok,
      egressIp,
      attemptsJson: attempts,
      err: ok ? null : lastResult?.outcome ?? null,
      qcrawlRequestId,
    });

    // domain_success: fire-and-forget upsert
    bumpDomainSuccess({
      domain,
      engine: lastEngine || 'chromium',
      ok,
      challenge: captchaDetected,
    }).catch(err => log?.error?.('[v1/render] domain_success error', err.message));

    if (lastResult && keepArtifacts) {
      // Failure path: await request_id to wire FK
      requestIdPromise.then(requestId =>
        insertFailureArtifact({
          attemptId: lastResult._attemptId,
          requestId,
          harPath: lastResult.harWritten ? lastResult._harPath : null,
          screenshotPath: lastResult.screenshotWritten ? lastResult._screenshotPath : null,
        })
      ).catch(err => log?.error?.('[v1/render] artifact error', err.message));
    } else if (lastResult) {
      // Cleanup happy-path files (success or non-error captcha-free 2xx)
      unlinkSafe(lastResult._harPath).catch(() => {});
      unlinkSafe(lastResult._screenshotPath).catch(() => {});
    }

    // Don't await any of the above before responding — request_log is fire-and-forget,
    // domain_success is fire-and-forget, artifact write resolves after request_log
    // flushes (~200ms). Response goes out immediately.

    metrics?.onRequest?.({ ok, captchaDetected, renderTimeMs });

    return res.status(200).json(responseBody);
  };
}

function buildResponse({
  returnFields, html, statusCode, finalUrl,
  renderTimeMs, egressIp, proxyUsed, attempts, captchaDetected,
  structured,
}) {
  const out = {
    render_time_ms: renderTimeMs,
    egress_ip: egressIp,
    proxy_used: proxyUsed,
    attempts,
    captcha_detected: captchaDetected,
  };
  if (returnFields.includes('html')) out.html = html;
  if (returnFields.includes('status')) out.status_code = statusCode;
  if (returnFields.includes('final_url')) out.final_url = finalUrl;
  if (returnFields.includes('markdown')) {
    out.markdown = htmlToMarkdown(html, finalUrl);
  }
  if (returnFields.includes('structured')) {
    out.structured = structured || { jsonld: [], opengraph: {}, twitter: {}, microdata: [], meta: {} };
  }
  return out;
}

function clampQcrawlRequestId(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  return raw.slice(0, QCRAWL_REQUEST_ID_MAX_CHARS);
}

function safeDomain(rawUrl) {
  try {
    return new URL(rawUrl).hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function unlinkSafe(p) {
  try { await fs.unlink(p); } catch { /* ignore */ }
}
