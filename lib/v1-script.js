/**
 * POST /v1/script — Action DSL for multi-step browser automation.
 *
 * Replaces hand-coded per-vertical "actors" with a config-driven action list.
 * Each action is { kind, ...params }. Actions run sequentially against one
 * browser context, returning per-step traces + final extractions.
 *
 * Action grammar:
 *   { "goto":        "https://..."  | {url, wait_until, timeout_ms} }
 *   { "click":       "selector"    | {selector, button, click_count, delay_ms, force} }
 *   { "type":        {selector, text, delay_ms, clear} }
 *   { "fill":        {selector, value} }
 *   { "press":       {selector?, key} }            // e.g. "Enter", "Tab", "Control+A"
 *   { "select":      {selector, values} }          // values: string[] for multi-select
 *   { "hover":       "selector" }
 *   { "check":       "selector" }                  // checkbox / radio
 *   { "uncheck":     "selector" }
 *   { "scroll":      {y?, x?, selector?} }
 *   { "wait":        {ms} }
 *   { "wait_for":    {selector, state?, timeout_ms?} }   // state: visible|hidden|attached|detached
 *   { "wait_for_url":{pattern, timeout_ms?} }
 *   { "back":        true }
 *   { "forward":     true }
 *   { "reload":      true }
 *   { "screenshot":  true | {full_page?, selector?} }    // captured + base64'd in response
 *   { "extract":     {<name>: "selector" | {selector, attr?, all?}, ...} }
 *   { "evaluate":    "js expression" }              // sandboxed; result returned
 *   { "set_viewport":{width, height} }
 *
 * Response (200):
 * {
 *   "status_code":      <last navigation status, or null>,
 *   "final_url":        <current page URL after all actions>,
 *   "render_time_ms":   <total wall>,
 *   "egress_ip":        ...,
 *   "proxy_used":       ...,
 *   "captcha_detected": ...,
 *   "actions": [                                  // per-step trace
 *     { "index": 0, "kind": "goto", "ok": true, "elapsed_ms": 800 },
 *     { "index": 1, "kind": "type", "ok": true, "elapsed_ms": 120 },
 *     { "index": 2, "kind": "click", "ok": false, "elapsed_ms": 5000, "error": "selector_not_found:#submit" }
 *   ],
 *   "screenshots":   [<b64 jpeg>, ...],   // present if any screenshot action ran
 *   "extractions":   {<merged keys from all extract actions>},
 *   "evaluations":   [<evaluate results in order>],
 *   "html":          <final page HTML>          // only if "html" in return
 * }
 *
 * Bearer auth + per-request proxy_url + engine choice + 403 escalation
 * NOT applied here — script is intended for single-engine deterministic flows.
 * Defaults to Camoufox for stealth (override with engine="chromium").
 */

import { randomUUID } from 'crypto';
import path from 'path';
import fs from 'fs/promises';

import { parseProxyUrl, contextOptionsForEngine } from './engine.js';
import { leaseBrowser } from './browser-pool.js';
import { detectCaptcha } from './captcha-markers.js';
import { probeEgressIp } from './egress-probe.js';

const KNOWN_FIELDS = new Set(['url', 'actions', 'timeout_seconds', 'viewport', 'proxy_url', 'engine', 'return']);
const ENGINES_VALID = new Set(['chromium', 'camoufox']);
const RETURN_VALID = new Set(['html', 'status', 'final_url', 'screenshots', 'extractions', 'evaluations', 'actions']);
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_TIMEOUT_S = 60;
const DEFAULT_RETURN = ['status', 'final_url', 'actions', 'extractions', 'evaluations'];
const MAX_ACTIONS = 50;
const MAX_EVALUATE_LENGTH = 4096;

class ContractError extends Error {
  constructor(status, body) { super(body.error); this.status = status; this.body = body; }
}

function clampQcrawlRequestId(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  return raw.slice(0, 128);
}
function safeDomain(rawUrl) {
  try { return new URL(rawUrl).hostname || 'unknown'; } catch { return 'unknown'; }
}

function validateRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, { error: 'invalid_json' });
  }
  for (const k of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(k)) throw new ContractError(400, { error: 'unknown_field', field: k });
  }
  if (raw.url !== undefined && (typeof raw.url !== 'string' || !raw.url)) {
    throw new ContractError(400, { error: 'invalid_field', field: 'url' });
  }
  if (!Array.isArray(raw.actions) || raw.actions.length === 0 || raw.actions.length > MAX_ACTIONS) {
    throw new ContractError(400, { error: 'invalid_field', field: 'actions' });
  }
  const timeoutSeconds = raw.timeout_seconds ?? DEFAULT_TIMEOUT_S;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600) {
    throw new ContractError(400, { error: 'invalid_field', field: 'timeout_seconds' });
  }
  const viewport = raw.viewport ?? DEFAULT_VIEWPORT;
  if (!viewport || typeof viewport !== 'object' || !Number.isInteger(viewport.width) ||
      !Number.isInteger(viewport.height)) {
    throw new ContractError(400, { error: 'invalid_field', field: 'viewport' });
  }
  if (raw.proxy_url !== undefined && raw.proxy_url !== null && typeof raw.proxy_url !== 'string') {
    throw new ContractError(400, { error: 'invalid_field', field: 'proxy_url' });
  }
  const engine = raw.engine ?? 'camoufox';
  if (!ENGINES_VALID.has(engine)) throw new ContractError(400, { error: 'invalid_field', field: 'engine' });
  const returnFields = raw.return ?? DEFAULT_RETURN;
  if (!Array.isArray(returnFields) || returnFields.length === 0 ||
      returnFields.some(f => !RETURN_VALID.has(f))) {
    throw new ContractError(400, { error: 'invalid_field', field: 'return' });
  }
  return {
    url: raw.url || null,
    actions: raw.actions,
    timeoutSeconds,
    viewport,
    proxyUrl: raw.proxy_url || null,
    engine,
    returnFields,
  };
}

export function createScriptHandler({ artifactsRoot, log, bootEgressIp, metrics }) {
  return async function v1Script(req, res) {
    const qcrawlRequestId = clampQcrawlRequestId(
      req.headers['qcrawl_request_id'] ?? req.headers['x-qcrawl-request-id']
    );

    let p;
    try {
      p = validateRequest(req.body);
    } catch (err) {
      if (err instanceof ContractError) return res.status(err.status).json(err.body);
      throw err;
    }

    const started = Date.now();
    const budgetMs = p.timeoutSeconds * 1000;
    const proxyDict = parseProxyUrl(p.proxyUrl);
    const attemptId = randomUUID();
    const harPath = path.join(artifactsRoot, `${attemptId}.har`);

    const trace = [];
    const screenshots = [];
    const extractions = {};
    const evaluations = [];
    let captchaDetected = false;
    let finalStatusCode = null;
    let finalUrl = p.url || '';
    let html = '';
    let ok = false;
    let lastError = null;

    let leased = null;
    let context = null;
    try {
      leased = await leaseBrowser(p.engine);
      const ctxOpts = contextOptionsForEngine({ engine: p.engine, viewport: p.viewport, proxy: proxyDict });
      ctxOpts.recordHar = { path: harPath, content: 'omit' };
      context = await leased.browser.newContext(ctxOpts);
      const page = await context.newPage();

      const r = await runScriptActions(page, p.actions, {
        initialUrl: p.url, startedAt: started, budgetMs,
      });
      // Hoist into the existing-scope vars expected below
      trace.push(...r.trace);
      screenshots.push(...r.screenshots);
      Object.assign(extractions, r.extractions);
      evaluations.push(...r.evaluations);
      lastError = r.lastError;
      captchaDetected = r.captchaDetected;
      finalUrl = r.finalUrl || finalUrl;
      finalStatusCode = r.finalStatusCode ?? finalStatusCode;
      html = r.html;
      ok = !lastError && trace.every(e => e.ok);
    } catch (err) {
      log?.error?.('[v1/script] launch error', err.message);
      lastError = err;
    } finally {
      if (context) await context.close().catch(() => {});
      if (leased) await leased.release().catch(() => {});
    }

    const renderTimeMs = Date.now() - started;
    let egressIp = bootEgressIp ?? null;
    if (p.proxyUrl) {
      const probed = await probeEgressIp(p.proxyUrl);
      if (probed) egressIp = probed;
    }
    // Build conditional response
    const body = {
      render_time_ms: renderTimeMs,
      egress_ip: egressIp,
      proxy_used: !!p.proxyUrl,
      captcha_detected: captchaDetected,
      engine: p.engine,
    };
    if (p.returnFields.includes('status')) body.status_code = finalStatusCode;
    if (p.returnFields.includes('final_url')) body.final_url = finalUrl;
    if (p.returnFields.includes('html')) body.html = html;
    if (p.returnFields.includes('actions')) body.actions = trace;
    if (p.returnFields.includes('screenshots')) body.screenshots = screenshots;
    if (p.returnFields.includes('extractions')) body.extractions = extractions;
    if (p.returnFields.includes('evaluations')) body.evaluations = evaluations;
    if (lastError) body.last_error = String(lastError.message || lastError).slice(0, 300);

    // Best-effort HAR cleanup — keep on failure (status>=400, captcha, or any action ok=false)
    const keepHar = !ok || captchaDetected || (finalStatusCode && finalStatusCode >= 400);
    if (!keepHar) {
      try { await fs.unlink(harPath); } catch {}
    }

    metrics?.onScript?.({ ok, captchaDetected, actionCount: trace.length, engine: p.engine });

    return res.status(200).json(body);
  };
}

function keyOf(action) {
  return Object.keys(action).find(k => k !== 'options') || 'unknown';
}

/**
 * Run a list of actions sequentially against an open page.
 * Exported so /v1/session/:id/script can reuse the same engine.
 *
 * @returns {Promise<{
 *   trace: Array, screenshots: Array<string>, extractions: Object,
 *   evaluations: Array, lastError: Error|null, captchaDetected: boolean,
 *   finalUrl: string, finalStatusCode: number|null, html: string
 * }>}
 */
export async function runScriptActions(page, actions, options = {}) {
  const { initialUrl = null, startedAt = Date.now(), budgetMs = 60000 } = options;
  const trace = [];
  const screenshots = [];
  const extractions = {};
  const evaluations = [];
  let lastError = null;
  let captchaDetected = false;
  let finalUrl = initialUrl || '';
  let finalStatusCode = null;
  let html = '';

  if (initialUrl) {
    const t0 = Date.now();
    try {
      const resp = await page.goto(initialUrl, { waitUntil: 'load', timeout: Math.min(15000, budgetMs) });
      finalStatusCode = resp ? resp.status() : null;
      finalUrl = page.url();
      trace.push({ index: -1, kind: 'goto', ok: true, elapsed_ms: Date.now() - t0, status_code: finalStatusCode });
    } catch (err) {
      trace.push({ index: -1, kind: 'goto', ok: false, elapsed_ms: Date.now() - t0, error: classifyErr(err) });
      lastError = err;
    }
  }

  for (let i = 0; i < actions.length; i++) {
    const elapsed = Date.now() - startedAt;
    if (elapsed > budgetMs - 500) {
      trace.push({ index: i, kind: keyOf(actions[i]), ok: false, elapsed_ms: 0, error: 'budget_exhausted' });
      break;
    }
    const remaining = budgetMs - elapsed;
    const t0 = Date.now();
    const action = actions[i];
    try {
      const result = await execAction(page, action, { remainingMs: remaining, screenshots, extractions, evaluations });
      finalUrl = page.url();
      if (result?.status_code !== undefined) finalStatusCode = result.status_code;
      trace.push({ index: i, kind: keyOf(action), ok: true, elapsed_ms: Date.now() - t0, ...result });
    } catch (err) {
      trace.push({ index: i, kind: keyOf(action), ok: false, elapsed_ms: Date.now() - t0, error: classifyErr(err) });
      lastError = err;
      break;
    }
  }

  try {
    html = await page.content();
    const title = await page.title().catch(() => '');
    const bodyText = await page.evaluate(() => document.body ? document.body.innerText.slice(0, 1200) : '').catch(() => '');
    captchaDetected = detectCaptcha(title, bodyText);
    finalUrl = page.url();
  } catch {}

  return { trace, screenshots, extractions, evaluations, lastError, captchaDetected, finalUrl, finalStatusCode, html };
}

async function execAction(page, action, { remainingMs, screenshots, extractions, evaluations }) {
  const tOpts = (ms) => ({ timeout: Math.min(ms ?? 10000, remainingMs - 100) });

  if (action.goto !== undefined) {
    const arg = action.goto;
    const url = typeof arg === 'string' ? arg : arg?.url;
    if (!url) throw new Error('goto:missing_url');
    const waitUntil = (typeof arg === 'object' && arg?.wait_until) || 'load';
    const resp = await page.goto(url, { waitUntil, ...tOpts(arg?.timeout_ms) });
    return { status_code: resp ? resp.status() : null };
  }
  if (action.click !== undefined) {
    const arg = action.click;
    const sel = typeof arg === 'string' ? arg : arg.selector;
    const opts = typeof arg === 'object' ? {
      button: arg.button, clickCount: arg.click_count, delay: arg.delay_ms, force: arg.force,
      ...tOpts(arg.timeout_ms),
    } : tOpts();
    await page.click(sel, opts);
    return {};
  }
  if (action.type !== undefined) {
    const { selector, text, delay_ms, clear, timeout_ms } = action.type;
    if (clear) await page.fill(selector, '', tOpts(timeout_ms));
    await page.type(selector, String(text ?? ''), { delay: delay_ms, ...tOpts(timeout_ms) });
    return {};
  }
  if (action.fill !== undefined) {
    const { selector, value, timeout_ms } = action.fill;
    await page.fill(selector, String(value ?? ''), tOpts(timeout_ms));
    return {};
  }
  if (action.press !== undefined) {
    const { selector, key, timeout_ms } = action.press;
    if (selector) await page.press(selector, key, tOpts(timeout_ms));
    else await page.keyboard.press(key);
    return {};
  }
  if (action.select !== undefined) {
    const { selector, values, timeout_ms } = action.select;
    await page.selectOption(selector, values, tOpts(timeout_ms));
    return {};
  }
  if (action.hover !== undefined) {
    const arg = action.hover;
    const sel = typeof arg === 'string' ? arg : arg.selector;
    await page.hover(sel, tOpts(arg?.timeout_ms));
    return {};
  }
  if (action.check !== undefined) {
    const arg = action.check;
    const sel = typeof arg === 'string' ? arg : arg.selector;
    await page.check(sel, tOpts(arg?.timeout_ms));
    return {};
  }
  if (action.uncheck !== undefined) {
    const arg = action.uncheck;
    const sel = typeof arg === 'string' ? arg : arg.selector;
    await page.uncheck(sel, tOpts(arg?.timeout_ms));
    return {};
  }
  if (action.scroll !== undefined) {
    const { y = 0, x = 0, selector } = action.scroll;
    if (selector) {
      await page.evaluate(({ s, x, y }) => {
        const el = document.querySelector(s);
        if (el) el.scrollBy(x, y);
      }, { s: selector, x, y });
    } else {
      await page.evaluate(({ x, y }) => window.scrollBy(x, y), { x, y });
    }
    return {};
  }
  if (action.wait !== undefined) {
    const ms = typeof action.wait === 'number' ? action.wait : action.wait.ms;
    await page.waitForTimeout(Math.min(ms ?? 1000, remainingMs - 100));
    return {};
  }
  if (action.wait_for !== undefined) {
    const arg = action.wait_for;
    const sel = typeof arg === 'string' ? arg : arg.selector;
    const state = (typeof arg === 'object' && arg.state) || 'visible';
    await page.waitForSelector(sel, { state, ...tOpts(arg?.timeout_ms) });
    return {};
  }
  if (action.wait_for_url !== undefined) {
    const { pattern, timeout_ms } = action.wait_for_url;
    await page.waitForURL(pattern, tOpts(timeout_ms));
    return {};
  }
  if (action.back) { await page.goBack({ waitUntil: 'load' }); return {}; }
  if (action.forward) { await page.goForward({ waitUntil: 'load' }); return {}; }
  if (action.reload) { await page.reload({ waitUntil: 'load' }); return {}; }
  if (action.screenshot !== undefined) {
    const arg = action.screenshot;
    const opts = { type: 'jpeg', quality: 80 };
    if (typeof arg === 'object') {
      if (arg.full_page) opts.fullPage = true;
      if (arg.selector) {
        const el = await page.$(arg.selector);
        if (!el) throw new Error(`screenshot:selector_not_found:${arg.selector}`);
        const b = await el.screenshot(opts);
        screenshots.push(b.toString('base64'));
        return { screenshot_index: screenshots.length - 1 };
      }
    }
    const b = await page.screenshot(opts);
    screenshots.push(b.toString('base64'));
    return { screenshot_index: screenshots.length - 1 };
  }
  if (action.extract !== undefined) {
    const spec = action.extract;
    const result = await page.evaluate((spec) => {
      const out = {};
      for (const [name, conf] of Object.entries(spec)) {
        const c = typeof conf === 'string' ? { selector: conf } : conf;
        const selector = c.selector;
        const attr = c.attr;
        const all = !!c.all;
        if (all) {
          const els = [...document.querySelectorAll(selector)];
          out[name] = els.map(el => attr ? el.getAttribute(attr) : (el.innerText || '').trim());
        } else {
          const el = document.querySelector(selector);
          out[name] = el ? (attr ? el.getAttribute(attr) : (el.innerText || '').trim()) : null;
        }
      }
      return out;
    }, spec);
    Object.assign(extractions, result);
    return { extracted_keys: Object.keys(spec) };
  }
  if (action.evaluate !== undefined) {
    const expr = String(action.evaluate || '').slice(0, MAX_EVALUATE_LENGTH);
    // Pass expr as a Playwright arg (serialized over the wire as JSON) so a
    // string with backticks or ${...} can't break out of the host template.
    // The page-side new Function() does compile + run the user expression in
    // the page context — intended semantics, but no host-side injection risk.
    const v = await page.evaluate(async (userExpr) => {
      try {
        // eslint-disable-next-line no-new-func
        const fn = new Function('return (async () => { return (' + userExpr + '); })()');
        return await fn();
      } catch (err) {
        return { __evaluate_error__: String(err && err.message || err).slice(0, 300) };
      }
    }, expr);
    evaluations.push(v);
    return { eval_index: evaluations.length - 1 };
  }
  if (action.set_viewport !== undefined) {
    await page.setViewportSize(action.set_viewport);
    return {};
  }
  throw new Error(`unknown_action:${keyOf(action)}`);
}

function classifyErr(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (msg.includes('timeout')) return 'timeout';
  if (msg.includes('selector_not_found') || msg.includes('not found')) return 'selector_not_found';
  if (msg.includes('strict mode violation')) return 'multiple_matches';
  if (msg.includes('frame was detached') || msg.includes('execution context')) return 'frame_navigated';
  return `error:${String(err?.message || err).slice(0, 200)}`;
}
