/**
 * POST /v1/render/stream — Server-Sent Events streaming render.
 *
 * Same request schema as /v1/render, but the response is text/event-stream
 * with progressive events:
 *
 *   event: open       (immediately, with request acknowledgment)
 *   event: status     (state transitions: lease/launch/navigate/wait)
 *   event: attempt    (per-attempt summary as each completes)
 *   event: result     (final response body, identical shape to /v1/render)
 *   event: error      (only on contract violations / 5xx)
 *
 * Native Express SSE — no extra library required.
 */

import { randomUUID } from 'crypto';
import path from 'path';
import fs from 'fs/promises';

import { parseProxyUrl } from './engine.js';
import { leaseBrowser } from './browser-pool.js';
import { renderOnce } from './tab-ops.js';
import {
  MAX_ATTEMPTS, VERDICT,
  engineForAttempt, classify, backoffBefore,
} from './engine-router.js';
import { SaturationError } from './v1-saturation.js';
import { bumpDomainSuccess, insertFailureArtifact } from './postgres.js';
import { queueRequest } from './log-queue.js';
import { htmlToMarkdown } from './markdown-extract.js';
import { probeEgressIp } from './egress-probe.js';

// Same schema constants as v1-render.js
const WAIT_UNTIL_VALID = new Set(['domcontentloaded', 'load', 'networkidle']);
const RETURN_FIELDS_VALID = new Set(['html', 'status', 'final_url', 'markdown', 'structured']); // markdown+structured supported as of v1.4
const KNOWN_FIELDS = new Set(['url', 'wait_until', 'timeout_seconds', 'viewport', 'proxy_url', 'return']);
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_TIMEOUT_S = 30;
const DEFAULT_RETURN = ['html', 'status', 'final_url'];

function clampQcrawlRequestId(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  return raw.slice(0, 128);
}

function safeDomain(rawUrl) {
  try { return new URL(rawUrl).hostname || 'unknown'; } catch { return 'unknown'; }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function unlinkSafe(p) { try { await fs.unlink(p); } catch {} }

function validateRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'invalid_json' };
  }
  for (const k of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(k)) return { error: 'unknown_field', field: k };
  }
  if (typeof raw.url !== 'string' || !raw.url) return { error: 'invalid_field', field: 'url' };
  const wait = raw.wait_until ?? 'load';
  if (!WAIT_UNTIL_VALID.has(wait)) return { error: 'invalid_field', field: 'wait_until' };
  const timeoutSeconds = raw.timeout_seconds ?? DEFAULT_TIMEOUT_S;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
    return { error: 'invalid_field', field: 'timeout_seconds' };
  }
  const viewport = raw.viewport ?? DEFAULT_VIEWPORT;
  if (!viewport || typeof viewport !== 'object' || !Number.isInteger(viewport.width) ||
      !Number.isInteger(viewport.height) || viewport.width < 100 || viewport.height < 100) {
    return { error: 'invalid_field', field: 'viewport' };
  }
  if (raw.proxy_url !== undefined && raw.proxy_url !== null && typeof raw.proxy_url !== 'string') {
    return { error: 'invalid_field', field: 'proxy_url' };
  }
  const returnFields = raw.return ?? DEFAULT_RETURN;
  if (!Array.isArray(returnFields) || returnFields.length === 0 ||
      returnFields.some(f => !RETURN_FIELDS_VALID.has(f))) {
    return { error: 'invalid_field', field: 'return' };
  }
  return {
    parsed: {
      url: raw.url,
      waitUntil: wait,
      timeoutSeconds,
      viewport,
      proxyUrl: raw.proxy_url || null,
      returnFields,
    },
  };
}

export function createStreamHandler({ gate, artifactsRoot, log, bootEgressIp, metrics }) {
  return async function v1RenderStream(req, res) {
    const qcrawlRequestId = clampQcrawlRequestId(
      req.headers['qcrawl_request_id'] ?? req.headers['x-qcrawl-request-id']
    );

    // Setup SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const emit = (event, data) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Validate
    const val = validateRequest(req.body);
    if (val.error) {
      emit('error', { ...val });
      res.end();
      return;
    }
    const parsed = val.parsed;

    emit('open', {
      request_id: qcrawlRequestId,
      url: parsed.url,
      max_attempts: MAX_ATTEMPTS,
      budget_ms: parsed.timeoutSeconds * 1000,
    });

    // Saturation gate
    let release;
    try {
      release = await gate.acquire();
    } catch (err) {
      if (err instanceof SaturationError) {
        emit('error', { error: 'render_queue_saturated' });
        res.end();
        return;
      }
      throw err;
    }

    const started = Date.now();
    const budgetMs = parsed.timeoutSeconds * 1000;
    const attempts = [];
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
        if (bo > 0) {
          emit('status', { phase: 'backoff', attempt: n, wait_ms: bo });
          await sleep(bo);
        }

        const remainingMs = budgetMs - (Date.now() - started);
        if (remainingMs < 1000) break;
        const engine = engineForAttempt(n);
        lastEngine = engine;
        const attemptId = randomUUID();
        const harPath = path.join(artifactsRoot, `${attemptId}.har`);
        const pngPath = path.join(artifactsRoot, `${attemptId}.jpg`);

        emit('status', { phase: 'lease', attempt: n, engine });
        const t0 = Date.now();
        let leased;
        try {
          leased = await leaseBrowser(engine);
        } catch (err) {
          attempts.push({
            attempt: n, engine, status_code: null,
            error: `browser_lease:${String(err.message || err).slice(0, 200)}`,
            elapsed_ms: Date.now() - t0,
          });
          emit('attempt', attempts[attempts.length - 1]);
          continue;
        }

        emit('status', { phase: 'navigate', attempt: n, engine, remaining_ms: remainingMs });
        let attemptOut;
        try {
          attemptOut = await renderOnce({
            browser: leased.browser, engine,
            url: parsed.url, waitUntil: parsed.waitUntil,
            timeoutMs: Math.min(remainingMs, budgetMs),
            viewport: parsed.viewport, captureHar: true, harPath, screenshotPath: pngPath,
            proxy: proxyDict,
            extractStructured: parsed.returnFields.includes('structured'),
          });
        } catch (err) {
          leased.markBad();
          attempts.push({
            attempt: n, engine, status_code: null,
            error: `render:${String(err.message || err).slice(0, 200)}`,
            elapsed_ms: Date.now() - t0,
          });
          emit('attempt', attempts[attempts.length - 1]);
          await leased.release().catch(() => {});
          continue;
        }
        await leased.release().catch(() => {});

        const elapsedMs = Date.now() - t0;
        const entry = {
          attempt: n, engine,
          status_code: attemptOut.statusCode,
          error: attemptOut.outcome,
          elapsed_ms: elapsedMs,
        };
        attempts.push(entry);
        emit('attempt', entry);
        attemptOut._attemptId = attemptId;
        attemptOut._harPath = harPath;
        attemptOut._screenshotPath = pngPath;
        lastResult = attemptOut;

        const verdict = classify(attemptOut.outcome, attemptOut.statusCode, engine, n);
        if (verdict === VERDICT.OK || verdict === VERDICT.PERMANENT) break;
        if (verdict === VERDICT.ESCALATE_403) {
          if (escalated403) break;
          escalated403 = true;
          continue;
        }
        if (escalated403) break;
        if (n === MAX_ATTEMPTS) break;
      }
    } finally {
      release();
    }

    const renderTimeMs = Date.now() - started;
    const ok = lastResult?.outcome === 'ok';
    const statusCode = lastResult?.statusCode ?? null;
    const captchaDetected = !!lastResult?.captchaDetected;
    const html = lastResult?.html ?? '';
    const finalUrl = lastResult?.finalUrl ?? parsed.url;
    let egressIp = bootEgressIp ?? null;
    if (parsed.proxyUrl) {
      const probed = await probeEgressIp(parsed.proxyUrl);
      if (probed) egressIp = probed;
    }
    const surfaceAttempts =
      (attempts.length === 1 && attempts[0].error === 'ok') ? [] : attempts;

    const body = {
      render_time_ms: renderTimeMs,
      egress_ip: egressIp,
      proxy_used: !!parsed.proxyUrl,
      attempts: surfaceAttempts,
      captcha_detected: captchaDetected,
    };
    if (parsed.returnFields.includes('html')) body.html = html;
    if (parsed.returnFields.includes('status')) body.status_code = statusCode;
    if (parsed.returnFields.includes('final_url')) body.final_url = finalUrl;

    // Emit extraction event(s) before result if markdown/structured were requested.
    if (parsed.returnFields.includes('structured')) {
      emit('extraction', { kind: 'structured', data: lastResult?.structured || null });
      body.structured = lastResult?.structured || null;
    }
    if (parsed.returnFields.includes('markdown')) {
      const md = htmlToMarkdown(html, finalUrl);
      emit('extraction', { kind: 'markdown', chars: md.markdown?.length || 0, readable: md.readable });
      body.markdown = md;
    }

    emit('result', body);
    res.end();
    metrics?.onStream?.({ ok, captchaDetected, renderTimeMs });

    // Persist (best-effort, fire-and-forget)
    const keepArtifacts =
      !ok || captchaDetected || (typeof statusCode === 'number' && statusCode >= 400);
    const requestIdPromise = queueRequest({
      url: parsed.url, domain,
      proxyPresent: !!parsed.proxyUrl,
      totalRenderTimeMs: renderTimeMs, statusCode,
      captchaDetected, ok, egressIp,
      attemptsJson: attempts,
      err: ok ? null : lastResult?.outcome ?? null,
      qcrawlRequestId,
    });
    bumpDomainSuccess({
      domain, engine: lastEngine || 'chromium', ok, challenge: captchaDetected,
    }).catch(() => {});
    if (lastResult && keepArtifacts) {
      requestIdPromise.then(requestId =>
        insertFailureArtifact({
          attemptId: lastResult._attemptId, requestId,
          harPath: lastResult.harWritten ? lastResult._harPath : null,
          screenshotPath: lastResult.screenshotWritten ? lastResult._screenshotPath : null,
        })
      ).catch(err => log?.error?.('[v1/stream] artifact error', err.message));
    } else if (lastResult) {
      unlinkSafe(lastResult._harPath);
      unlinkSafe(lastResult._screenshotPath);
    }
  };
}
