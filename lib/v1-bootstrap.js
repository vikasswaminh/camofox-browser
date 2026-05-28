/**
 * Bootstrap module — mounts qbrowser v1.x contract surface onto upstream Express app.
 *
 * Routes mounted:
 *   POST /v1/render                     — main render (v1.1)
 *   POST /v1/render/stream              — SSE streaming render (v1.3)
 *   POST /v1/script                     — action DSL (v1.3)
 *   POST /v1/session                    — create session (v1.3)
 *   GET  /v1/session/:id                — session metadata (v1.3)
 *   DELETE /v1/session/:id              — delete session (v1.3)
 *   POST /v1/session/:id/render         — render in persistent context (v1.3)
 *   GET  /v1/artifacts/:id/:kind        — failure HAR / screenshot (v1.1)
 *
 * Env vars:
 *   DATABASE_URL          (default postgres://qbrowser:qbrowser_dev@localhost/qbrowser)
 *   QBROWSER_BEARER       (REQUIRED; if absent v1 mount is skipped)
 *   MAX_INFLIGHT          (default 60)
 *   MAX_QUEUE             (default 30)
 *   BOOT_EGRESS_IP        (override; otherwise probed via ipinfo.io at boot)
 *   ARTIFACTS_ROOT        (default /opt/qbrowser/artifacts)
 *   SESSIONS_ROOT         (default /opt/qbrowser/sessions)
 *   RUN_MIGRATIONS        (default '1')
 */

import { Counter, Gauge, Histogram } from 'prom-client';
import { initPostgres, aggregateLastHour } from './postgres.js';
import { runMigrations } from './migrate.js';
import { SaturationGate } from './v1-saturation.js';
import { createRenderHandler, setBootEgressIp } from './v1-render.js';
import { createArtifactsHandler } from './v1-artifacts.js';
import { createStreamHandler } from './v1-stream.js';
import { createScriptHandler } from './v1-script.js';
import { createSessionHandlers } from './v1-session.js';
import { initBrowserPool, poolsSnapshot } from './browser-pool.js';

const DEFAULT_DATABASE_URL = 'postgres://qbrowser:qbrowser_dev@localhost/qbrowser';
const DEFAULT_ARTIFACTS_ROOT = '/opt/qbrowser/artifacts';
const DEFAULT_SESSIONS_ROOT = '/opt/qbrowser/sessions';

export async function mountV1Routes({ app, log, register }) {
  const bearer = process.env.QBROWSER_BEARER;
  if (!bearer) {
    log?.warn?.('[v1] QBROWSER_BEARER not set — skipping /v1/* mount');
    return null;
  }

  const databaseUrl = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
  const artifactsRoot = process.env.ARTIFACTS_ROOT || DEFAULT_ARTIFACTS_ROOT;
  const sessionsRoot = process.env.SESSIONS_ROOT || DEFAULT_SESSIONS_ROOT;
  const maxInflight = Number(process.env.MAX_INFLIGHT || 60);
  const maxQueue = Number(process.env.MAX_QUEUE || 30);
  const runMig = (process.env.RUN_MIGRATIONS || '1') !== '0';

  // Artifact + sessions dirs
  const fsmod = await import('fs');
  fsmod.mkdirSync(artifactsRoot, { recursive: true });
  fsmod.mkdirSync(sessionsRoot, { recursive: true });

  // Postgres
  const pool = initPostgres({ url: databaseUrl });
  if (runMig) {
    await runMigrations(pool, { log });
  }

  // Saturation gate
  const gate = new SaturationGate({ maxInflight, maxQueue });

  // Browser pool (warms in background)
  initBrowserPool({ log });

  // Boot egress IP probe
  const bootIp = process.env.BOOT_EGRESS_IP || await probeBootEgress(log);
  setBootEgressIp(bootIp);
  log?.info?.('[v1] boot egress IP', bootIp);

  // Prometheus extension
  const metrics = installMetrics(register, gate);

  // Bearer middleware (lowercase per qcrawl contract)
  function bearerGuard(req, res, next) {
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    const token = m ? m[1].trim() : null;
    if (!token || !timingSafeEq(token, bearer)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  }

  // JSON body parser scoped to v1 routes — larger limit for /v1/script action lists
  const expressMod = await import('express');
  const jsonBody = expressMod.default.json({ limit: '1mb' });

  // Handlers
  const renderHandler = createRenderHandler({ gate, metrics, artifactsRoot, log });
  const streamHandler = createStreamHandler({ gate, artifactsRoot, log, bootEgressIp: bootIp, metrics });
  const scriptHandler = createScriptHandler({ artifactsRoot, log, bootEgressIp: bootIp, metrics });
  const sessionH = createSessionHandlers({ artifactsRoot, log, bootEgressIp: bootIp, metrics });
  const artifactsHandler = createArtifactsHandler({ artifactsRoot, log });

  // Mount
  app.post('/v1/render',                 bearerGuard, jsonBody, renderHandler);
  app.post('/v1/render/stream',          bearerGuard, jsonBody, streamHandler);
  app.post('/v1/script',                 bearerGuard, jsonBody, scriptHandler);
  app.post('/v1/session',                bearerGuard, jsonBody, sessionH.create);
  app.get( '/v1/session/:id',            bearerGuard,            sessionH.getSession);
  app.delete('/v1/session/:id',          bearerGuard,            sessionH.deleteSession);
  app.post('/v1/session/:id/render',     bearerGuard, jsonBody, sessionH.renderInSession);
  app.post('/v1/session/:id/script',     bearerGuard, jsonBody, sessionH.scriptInSession);
  app.get( '/v1/artifacts/:id/:kind',    bearerGuard,            artifactsHandler);

  log?.info?.('[v1] routes mounted: render, render/stream, script, session/{create,get,delete,render,script}, artifacts');

  return { gate, pool, artifactsRoot, sessionsRoot };
}

function timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function probeBootEgress(log) {
  try {
    const res = await fetch('https://ipinfo.io/json', { signal: AbortSignal.timeout(5000) });
    const j = await res.json();
    return j?.ip || null;
  } catch (err) {
    log?.warn?.('[v1] boot egress probe failed', err.message);
    return null;
  }
}

function installMetrics(register, gate) {
  const reg = register || undefined;
  const requestsTotal = new Counter({
    name: 'qbrowser_requests_total',
    help: 'Total /v1/render requests',
    labelNames: ['ok'],
    registers: reg ? [reg] : undefined,
  });
  const captchaTotal = new Counter({
    name: 'qbrowser_captcha_total',
    help: 'Total /v1/render responses with captcha_detected=true',
    registers: reg ? [reg] : undefined,
  });
  const renderHist = new Histogram({
    name: 'qbrowser_render_ms',
    help: '/v1/render total wall-clock time in ms',
    buckets: [50, 100, 250, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000],
    registers: reg ? [reg] : undefined,
  });
  const attemptCounter = new Counter({
    name: 'qbrowser_attempts_total',
    help: 'Total attempts inside /v1/render by engine and outcome',
    labelNames: ['engine', 'outcome'],
    registers: reg ? [reg] : undefined,
  });
  const inflightGauge = new Gauge({
    name: 'qbrowser_inflight',
    help: 'Current /v1/render inflight',
    collect() { this.set(gate.snapshot().inflight); },
    registers: reg ? [reg] : undefined,
  });
  const maxInflightGauge = new Gauge({
    name: 'qbrowser_max_inflight',
    help: 'Configured MAX_INFLIGHT',
    collect() { this.set(gate.snapshot().max_inflight); },
    registers: reg ? [reg] : undefined,
  });

  // New endpoint counters (v1.4)
  const scriptTotal = new Counter({
    name: 'qbrowser_script_total', help: 'Total /v1/script calls',
    labelNames: ['ok', 'engine'], registers: reg ? [reg] : undefined,
  });
  const streamTotal = new Counter({
    name: 'qbrowser_stream_total', help: 'Total /v1/render/stream calls',
    labelNames: ['ok'], registers: reg ? [reg] : undefined,
  });
  const sessionRenderTotal = new Counter({
    name: 'qbrowser_session_render_total', help: 'Total /v1/session/:id/render calls',
    labelNames: ['ok', 'engine'], registers: reg ? [reg] : undefined,
  });
  const sessionScriptTotal = new Counter({
    name: 'qbrowser_session_script_total', help: 'Total /v1/session/:id/script calls',
    labelNames: ['ok', 'engine'], registers: reg ? [reg] : undefined,
  });

  return {
    onAttempt({ engine, outcome }) { attemptCounter.inc({ engine, outcome }); },
    onRequest({ ok, captchaDetected, renderTimeMs }) {
      requestsTotal.inc({ ok: ok ? 'true' : 'false' });
      if (captchaDetected) captchaTotal.inc();
      renderHist.observe(renderTimeMs);
    },
    onScript({ ok, engine }) {
      scriptTotal.inc({ ok: ok ? 'true' : 'false', engine: engine || 'camoufox' });
    },
    onStream({ ok }) {
      streamTotal.inc({ ok: ok ? 'true' : 'false' });
    },
    onSessionRender({ ok, engine }) {
      sessionRenderTotal.inc({ ok: ok ? 'true' : 'false', engine: engine || 'unknown' });
    },
    onSessionScript({ ok, engine }) {
      sessionScriptTotal.inc({ ok: ok ? 'true' : 'false', engine: engine || 'unknown' });
    },
  };
}

export { aggregateLastHour };
