/**
 * Async request_log writer.
 *
 * Replaces per-request synchronous INSERT with a batched multi-row INSERT
 * flushed every BATCH_INTERVAL_MS (200ms default) or when the buffer reaches
 * BATCH_MAX_ROWS (200 default).
 *
 * Each queued row gets a Promise that resolves to the assigned request_log.id
 * when the batch flushes. Failure-path callers `await` it before writing the
 * failure_artifacts FK; success-path callers fire-and-forget.
 *
 * On process shutdown, drains the queue with a final synchronous flush.
 */

import { getPool } from './postgres.js';

const BATCH_INTERVAL_MS = 200;
const BATCH_MAX_ROWS = 200;

const pending = []; // [{ row, resolve, reject }]
let timer = null;
let shuttingDown = false;
let flushInFlight = false;

function startTimer() {
  if (timer || shuttingDown) return;
  timer = setInterval(() => { flush().catch(() => {}); }, BATCH_INTERVAL_MS);
  timer.unref?.();
}

export function queueRequest(row) {
  return new Promise((resolve, reject) => {
    pending.push({ row, resolve, reject });
    startTimer();
    if (pending.length >= BATCH_MAX_ROWS) {
      // Trigger immediate flush; don't wait on the interval.
      flush().catch(() => {});
    }
  });
}

async function flush() {
  if (flushInFlight || pending.length === 0) return;
  flushInFlight = true;
  const batch = pending.splice(0, BATCH_MAX_ROWS);
  try {
    const cols = [
      'url', 'domain', 'proxy_url_present', 'total_render_time_ms', 'status_code',
      'captcha_detected', 'ok', 'egress_ip', 'attempts_json', 'err', 'qcrawl_request_id',
    ];
    const params = [];
    const placeholders = batch.map((entry, i) => {
      const r = entry.row;
      const base = i * cols.length;
      params.push(
        r.url, r.domain, !!r.proxyPresent,
        r.totalRenderTimeMs ?? null, r.statusCode ?? null,
        !!r.captchaDetected, !!r.ok,
        r.egressIp ?? null,
        JSON.stringify(r.attemptsJson ?? []),
        r.err ?? null,
        r.qcrawlRequestId ?? null,
      );
      return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9}::jsonb,$${base + 10},$${base + 11})`;
    });
    const sql = `INSERT INTO request_log (${cols.join(',')}) VALUES ${placeholders.join(',')} RETURNING id`;
    const res = await getPool().query(sql, params);
    res.rows.forEach((row, i) => batch[i].resolve(row.id));
  } catch (err) {
    batch.forEach(entry => entry.reject(err));
  } finally {
    flushInFlight = false;
    if (pending.length >= BATCH_MAX_ROWS) {
      // More accumulated while we were flushing — drain again.
      setImmediate(() => flush().catch(() => {}));
    }
  }
}

export async function drain() {
  shuttingDown = true;
  if (timer) { clearInterval(timer); timer = null; }
  while (pending.length > 0) {
    await flush();
  }
}

// Best-effort drain on process exit.
process.on('beforeExit', () => { drain().catch(() => {}); });
process.on('SIGTERM', () => { drain().catch(() => {}); });
process.on('SIGINT', () => { drain().catch(() => {}); });
