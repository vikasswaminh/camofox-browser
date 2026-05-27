/**
 * Bootstrap module for the qbrowser v1.1 contract surface. Mounts /v1/render
 * and /v1/artifacts onto the existing Express app and wires Postgres + the
 * saturation gate + boot-time egress IP discovery + Prometheus extension.
 *
 * Called from server.js after the existing routes are registered.
 *
 * Env vars consumed:
 *   DATABASE_URL          (default postgres://qbrowser:qbrowser_dev@localhost/qbrowser)
 *   QBROWSER_BEARER       (REQUIRED for v1 routes; if absent v1 mount is skipped)
 *   MAX_INFLIGHT          (default 60)
 *   MAX_QUEUE             (default 30)
 *   BOOT_EGRESS_IP        (override; otherwise probed via ipinfo.io at boot)
 *   ARTIFACTS_ROOT        (default /opt/qbrowser/artifacts)
 *   RUN_MIGRATIONS        (default '1'; set to '0' to skip)
 */

import { Counter, Gauge, Histogram } from 'prom-client';
import { initPostgres, aggregateLastHour } from './postgres.js';
import { runMigrations } from './migrate.js';
import { SaturationGate } from './v1-saturation.js';
import { createRenderHandler, setBootEgressIp } from './v1-render.js';
import { createArtifactsHandler } from './v1-artifacts.js';
import { initBrowserPool, poolsSnapshot } from './browser-pool.js';

const DEFAULT_DATABASE_URL = 'postgres://qbrowser:qbrowser_dev@localhost/qbrowser';
const DEFAULT_ARTIFACTS_ROOT = '/opt/qbrowser/artifacts';

export async function mountV1Routes({ app, log, register }) {
  const bearer = process.env.QBROWSER_BEARER;
  if (!bearer) {
    log?.warn?.('[v1] QBROWSER_BEARER not set — skipping /v1/* mount');
    return null;
  }

  const databaseUrl = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
  const artifactsRoot = process.env.ARTIFACTS_ROOT || DEFAULT_ARTIFACTS_ROOT;
  const maxInflight = Number(process.env.MAX_INFLIGHT || 60);
  const maxQueue = Number(process.env.MAX_QUEUE || 30);
  const runMig = (process.env.RUN_MIGRATIONS || '1') !== '0';

  // Artifacts dir
  const fsmod = await import('fs');
  fsmod.mkdirSync(artifactsRoot, { recursive: true });

  // Postgres
  const pool = initPostgres({ url: databaseUrl });
  if (runMig) {
    await runMigrations(pool, { log });
  }

  // Saturation gate
  const gate = new SaturationGate({ maxInflight, maxQueue });

  // Browser pool — warms in background
  initBrowserPool({ log });

  // Boot egress IP probe (best effort)
  const bootIp = process.env.BOOT_EGRESS_IP || await probeBootEgress(log);
  setBootEgressIp(bootIp);
  log?.info?.('[v1] boot egress IP', bootIp);

  // Prometheus extension
  const metrics = installMetrics(register, gate);

  // Bearer middleware (strict; lowercase response shape per qcrawl contract)
  function bearerGuard(req, res, next) {
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    const token = m ? m[1].trim() : null;
    if (!token || !timingSafeEq(token, bearer)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  }

  // JSON body parser scoped to v1 routes
  const expressMod = await import('express');
  const jsonBody = expressMod.default.json({ limit: '256kb' });

  // Mount
  app.post(
    '/v1/render',
    bearerGuard,
    jsonBody,
    createRenderHandler({ gate, metrics, artifactsRoot, log }),
  );

  app.get(
    '/v1/artifacts/:id/:kind',
    bearerGuard,
    createArtifactsHandler({ artifactsRoot, log }),
  );

  log?.info?.('[v1] /v1/render and /v1/artifacts mounted');

  return { gate, pool, artifactsRoot };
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

  return {
    onAttempt({ engine, outcome }) { attemptCounter.inc({ engine, outcome }); },
    onRequest({ ok, captchaDetected, renderTimeMs }) {
      requestsTotal.inc({ ok: ok ? 'true' : 'false' });
      if (captchaDetected) captchaTotal.inc();
      renderHist.observe(renderTimeMs);
    },
  };
}

export { aggregateLastHour }; // re-export for /metrics rendering elsewhere if needed
