/**
 * /v1/session/* — persistent browser session with stable user_data_dir.
 *
 * Lifecycle:
 *   POST   /v1/session                       -> { session_id, engine, expires_at }
 *   GET    /v1/session/:id                   -> metadata
 *   POST   /v1/session/:id/render            -> render with persistent_context
 *   POST   /v1/session/:id/script            -> script with persistent_context
 *   DELETE /v1/session/:id                   -> close + wipe user_data_dir
 *
 * Storage: sessions table (id, engine, user_data_dir, created_at, expires_at, use_count).
 * Profile dirs live under SESSIONS_ROOT (default /opt/qbrowser/sessions/<id>).
 *
 * Sessions reuse the user_data_dir across calls, which gives:
 *   - Cookies persist
 *   - localStorage persists
 *   - Cached resources persist (page loads faster on subsequent calls)
 *
 * Trade-off: sessions BYPASS the warm browser pool. Each session call runs
 * launchPersistentContext() against its own dir — adds ~1-2s vs pooled.
 * Worth it because the cookies are the win.
 *
 * Expiry: 7 days by default. Background sweeper deletes expired dirs.
 */

import { randomUUID } from 'crypto';
import path from 'path';
import fs from 'fs/promises';
import { firefox, chromium } from 'playwright-core';
import { launchOptions } from 'camoufox-js';
import { getPool } from './postgres.js';
import { normalizePlaywrightProxy } from './proxy.js';
import { parseProxyUrl, contextOptionsForEngine } from './engine.js';
import { renderOnce } from './tab-ops.js';
import { detectCaptcha } from './captcha-markers.js';
import { runScriptActions } from './v1-script.js';
import { probeEgressIp } from './egress-probe.js';

const DEFAULT_SESSIONS_ROOT = process.env.SESSIONS_ROOT || '/opt/qbrowser/sessions';
const SESSION_TTL_DAYS = Number(process.env.SESSION_TTL_DAYS || 7);
const ENGINES_VALID = new Set(['chromium', 'camoufox']);

// ─── DB helpers ────────────────────────────────────────────────────────────

async function dbCreate({ id, engine, userDataDir }) {
  await getPool().query(
    `INSERT INTO sessions (id, engine, user_data_dir, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '${SESSION_TTL_DAYS} days')`,
    [id, engine, userDataDir]
  );
}

async function dbTouch(id) {
  await getPool().query(
    `UPDATE sessions SET last_used_at = NOW(), use_count = use_count + 1 WHERE id = $1`,
    [id]
  );
}

async function dbGet(id) {
  const r = await getPool().query(
    `SELECT id, engine, user_data_dir, created_at, last_used_at, expires_at, use_count
     FROM sessions WHERE id = $1 AND expires_at > NOW()`,
    [id]
  );
  return r.rows[0] || null;
}

async function dbDelete(id) {
  await getPool().query(`DELETE FROM sessions WHERE id = $1`, [id]);
}

async function dbSweepExpired() {
  const r = await getPool().query(
    `DELETE FROM sessions WHERE expires_at < NOW() RETURNING id, user_data_dir`
  );
  return r.rows;
}

// ─── Launch helpers (persistent_context) ───────────────────────────────────

async function launchPersistent({ engine, userDataDir, proxy, viewport }) {
  if (engine === 'chromium') {
    return await chromium.launchPersistentContext(userDataDir, {
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
      proxy,
      viewport,
      ignoreHTTPSErrors: !!proxy,
    });
  }
  // Camoufox/Firefox
  const opts = await launchOptions({
    headless: true,
    proxy,
    geoip: !!proxy,
    user_data_dir: userDataDir,
    persistent_context: true,
  });
  opts.proxy = normalizePlaywrightProxy(opts.proxy);
  // Playwright's firefox.launchPersistentContext accepts standard Playwright options;
  // camoufox-js launchOptions returns those + extra fingerprint hints baked into prefs.
  return await firefox.launchPersistentContext(userDataDir, {
    ...opts,
    viewport,
    ignoreHTTPSErrors: !!proxy,
  });
}

// ─── Handlers ──────────────────────────────────────────────────────────────

export function createSessionHandlers({ artifactsRoot, log, bootEgressIp, metrics }) {
  // Background sweeper — runs hourly
  setInterval(async () => {
    try {
      const expired = await dbSweepExpired();
      for (const row of expired) {
        await fs.rm(row.user_data_dir, { recursive: true, force: true }).catch(() => {});
      }
      if (expired.length) log?.info?.('[v1/session] swept expired', { count: expired.length });
    } catch (err) {
      log?.error?.('[v1/session] sweeper error', err.message);
    }
  }, 60 * 60 * 1000).unref?.();

  /**
   * POST /v1/session  { engine?: 'chromium'|'camoufox' }
   */
  async function create(req, res) {
    const body = req.body || {};
    const engine = body.engine || 'camoufox';
    if (!ENGINES_VALID.has(engine)) {
      return res.status(400).json({ error: 'invalid_field', field: 'engine' });
    }
    const id = randomUUID();
    const userDataDir = path.join(DEFAULT_SESSIONS_ROOT, id);
    await fs.mkdir(userDataDir, { recursive: true });
    await dbCreate({ id, engine, userDataDir });
    return res.status(200).json({
      session_id: id,
      engine,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + SESSION_TTL_DAYS * 86400 * 1000).toISOString(),
    });
  }

  /**
   * GET /v1/session/:id
   */
  async function getSession(req, res) {
    const session = await dbGet(req.params.id);
    if (!session) return res.status(404).json({ error: 'not_found' });
    return res.status(200).json({
      session_id: session.id,
      engine: session.engine,
      created_at: session.created_at,
      last_used_at: session.last_used_at,
      expires_at: session.expires_at,
      use_count: Number(session.use_count),
    });
  }

  /**
   * DELETE /v1/session/:id
   */
  async function deleteSession(req, res) {
    const session = await dbGet(req.params.id);
    if (!session) return res.status(404).json({ error: 'not_found' });
    await dbDelete(session.id);
    await fs.rm(session.user_data_dir, { recursive: true, force: true }).catch(() => {});
    return res.status(200).json({ deleted: true });
  }

  /**
   * POST /v1/session/:id/render  — body matches /v1/render minus engine routing
   */
  async function renderInSession(req, res) {
    const session = await dbGet(req.params.id);
    if (!session) return res.status(404).json({ error: 'not_found' });

    const body = req.body || {};
    if (typeof body.url !== 'string' || !body.url) {
      return res.status(400).json({ error: 'invalid_field', field: 'url' });
    }
    const waitUntil = body.wait_until || 'load';
    const timeoutMs = (body.timeout_seconds || 30) * 1000;
    const viewport = body.viewport || { width: 1280, height: 800 };
    const proxyDict = parseProxyUrl(body.proxy_url || null);

    const started = Date.now();
    const attemptId = randomUUID();
    const harPath = path.join(artifactsRoot, `${attemptId}.har`);
    const pngPath = path.join(artifactsRoot, `${attemptId}.jpg`);

    let context;
    let attemptOut;
    try {
      context = await launchPersistent({
        engine: session.engine, userDataDir: session.user_data_dir,
        proxy: proxyDict, viewport,
      });

      // persistent context already includes a page on creation in Chromium,
      // and we create one on Firefox. Use a single page.
      let page = context.pages()[0];
      if (!page) page = await context.newPage();

      const resp = await page.goto(body.url, { waitUntil, timeout: timeoutMs });
      const statusCode = resp ? resp.status() : null;
      const html = await page.content();
      const title = await page.title().catch(() => '');
      const bodyText = await page.evaluate(() => document.body ? document.body.innerText.slice(0, 1200) : '').catch(() => '');
      const captchaDetected = detectCaptcha(title, bodyText);

      attemptOut = {
        statusCode, finalUrl: page.url(), html, captchaDetected,
      };
    } catch (err) {
      attemptOut = {
        statusCode: null, finalUrl: body.url, html: '', captchaDetected: false,
        error: String(err.message || err).slice(0, 300),
      };
    } finally {
      if (context) await context.close().catch(() => {});
    }

    await dbTouch(session.id);

    const renderTimeMs = Date.now() - started;
    let egressIp = bootEgressIp ?? null;
    if (body.proxy_url) {
      const probed = await probeEgressIp(body.proxy_url);
      if (probed) egressIp = probed;
    }
    return res.status(200).json({
      session_id: session.id,
      engine: session.engine,
      render_time_ms: renderTimeMs,
      egress_ip: egressIp,
      proxy_used: !!body.proxy_url,
      captcha_detected: attemptOut.captchaDetected,
      status_code: attemptOut.statusCode,
      final_url: attemptOut.finalUrl,
      html: attemptOut.html,
      error: attemptOut.error,
    });
  }

  /**
   * POST /v1/session/:id/script — run an action DSL against persistent context.
   * Body schema mirrors /v1/script (url, actions, viewport, proxy_url, return).
   * Engine is fixed to the session's engine.
   */
  async function scriptInSession(req, res) {
    const session = await dbGet(req.params.id);
    if (!session) return res.status(404).json({ error: 'not_found' });

    const body = req.body || {};
    if (!Array.isArray(body.actions) || body.actions.length === 0 || body.actions.length > 50) {
      return res.status(400).json({ error: 'invalid_field', field: 'actions' });
    }
    const timeoutSeconds = body.timeout_seconds ?? 60;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600) {
      return res.status(400).json({ error: 'invalid_field', field: 'timeout_seconds' });
    }
    const viewport = body.viewport ?? { width: 1280, height: 800 };
    const proxyDict = parseProxyUrl(body.proxy_url || null);
    const initialUrl = body.url || null;

    const started = Date.now();
    const budgetMs = timeoutSeconds * 1000;
    let context = null;
    let result = null;
    let lastError = null;
    try {
      context = await launchPersistent({
        engine: session.engine, userDataDir: session.user_data_dir,
        proxy: proxyDict, viewport,
      });
      let page = context.pages()[0];
      if (!page) page = await context.newPage();
      result = await runScriptActions(page, body.actions, {
        initialUrl, startedAt: started, budgetMs,
      });
    } catch (err) {
      lastError = err;
      log?.error?.('[v1/session/script] launch error', err.message);
    } finally {
      if (context) await context.close().catch(() => {});
    }

    await dbTouch(session.id);
    const renderTimeMs = Date.now() - started;
    const ok = !!result && !result.lastError && result.trace.every(e => e.ok);

    metrics?.onSessionScript?.({ ok, engine: session.engine });

    let scriptEgressIp = bootEgressIp ?? null;
    if (body.proxy_url) {
      const probed = await probeEgressIp(body.proxy_url);
      if (probed) scriptEgressIp = probed;
    }
    return res.status(200).json({
      session_id: session.id,
      engine: session.engine,
      render_time_ms: renderTimeMs,
      egress_ip: scriptEgressIp,
      proxy_used: !!body.proxy_url,
      captcha_detected: !!result?.captchaDetected,
      status_code: result?.finalStatusCode ?? null,
      final_url: result?.finalUrl ?? initialUrl,
      actions: result?.trace || [],
      screenshots: result?.screenshots || [],
      extractions: result?.extractions || {},
      evaluations: result?.evaluations || [],
      ...(lastError ? { last_error: String(lastError.message || lastError).slice(0, 300) } : {}),
    });
  }

  // metrics on basic session render
  const renderWithMetrics = async (req, res) => {
    const wrapped = renderInSession.bind(null);
    const origJson = res.json.bind(res);
    res.json = (body) => {
      metrics?.onSessionRender?.({ ok: body?.status_code && body.status_code < 400, engine: body?.engine });
      return origJson(body);
    };
    return wrapped(req, res);
  };

  return { create, getSession, deleteSession, renderInSession: renderWithMetrics, scriptInSession };
}
