/**
 * Postgres data layer for qbrowser. All v1 contract persistence lives here.
 *
 * Initializes a single pg.Pool and exposes typed accessor functions. No raw
 * SQL outside this module.
 */

import pg from 'pg';

let pool = null;

export function initPostgres({ url, max = 10 } = {}) {
  if (pool) return pool;
  pool = new pg.Pool({
    connectionString: url,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on('error', (err) => {
    // Log but don't crash — pool will recover transient PG drops.
    console.error('[postgres] pool error', err.message);
  });
  return pool;
}

export function getPool() {
  if (!pool) throw new Error('postgres not initialized; call initPostgres first');
  return pool;
}

/**
 * Insert a request_log row. Returns the new id.
 *
 * @returns {Promise<number>}
 */
export async function logRequest({
  url,
  domain,
  proxyPresent,
  totalRenderTimeMs,
  statusCode,
  captchaDetected,
  ok,
  egressIp,
  attemptsJson,
  err,
  qcrawlRequestId,
}) {
  const sql = `
    INSERT INTO request_log
      (url, domain, proxy_url_present, total_render_time_ms, status_code,
       captcha_detected, ok, egress_ip, attempts_json, err, qcrawl_request_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
    RETURNING id
  `;
  const r = await getPool().query(sql, [
    url,
    domain,
    !!proxyPresent,
    totalRenderTimeMs ?? null,
    statusCode ?? null,
    !!captchaDetected,
    !!ok,
    egressIp ?? null,
    JSON.stringify(attemptsJson ?? []),
    err ?? null,
    qcrawlRequestId ?? null,
  ]);
  return r.rows[0].id;
}

export async function bumpDomainSuccess({ domain, engine, ok, challenge }) {
  const sql = `
    INSERT INTO domain_success
      (domain, engine, ok_count, fail_count, challenge_count, last_ok_at, last_fail_at)
    VALUES
      ($1, $2,
       CASE WHEN $3 THEN 1 ELSE 0 END,
       CASE WHEN $3 THEN 0 ELSE 1 END,
       CASE WHEN $4 THEN 1 ELSE 0 END,
       CASE WHEN $3 THEN NOW() ELSE NULL END,
       CASE WHEN $3 THEN NULL ELSE NOW() END)
    ON CONFLICT (domain, engine) DO UPDATE SET
      ok_count        = domain_success.ok_count        + (CASE WHEN $3 THEN 1 ELSE 0 END),
      fail_count      = domain_success.fail_count      + (CASE WHEN $3 THEN 0 ELSE 1 END),
      challenge_count = domain_success.challenge_count + (CASE WHEN $4 THEN 1 ELSE 0 END),
      last_ok_at      = CASE WHEN $3 THEN NOW() ELSE domain_success.last_ok_at END,
      last_fail_at    = CASE WHEN $3 THEN domain_success.last_fail_at ELSE NOW() END
  `;
  await getPool().query(sql, [domain, engine, !!ok, !!challenge]);
}

export async function insertFailureArtifact({ attemptId, requestId, harPath, screenshotPath }) {
  const sql = `
    INSERT INTO failure_artifacts (attempt_id, request_id, har_path, screenshot_path)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (attempt_id) DO NOTHING
  `;
  await getPool().query(sql, [attemptId, requestId, harPath ?? null, screenshotPath ?? null]);
}

/**
 * Look up artifact path by either internal request_log.id (numeric) OR
 * qcrawl_request_id (string). Returns { harPath, screenshotPath } or null.
 */
export async function findArtifactPaths(idOrQcrawlId) {
  const pool_ = getPool();
  const numeric = /^\d+$/.test(idOrQcrawlId);
  const requestIdRow = numeric
    ? { id: Number(idOrQcrawlId) }
    : (await pool_.query(
        'SELECT id FROM request_log WHERE qcrawl_request_id = $1 ORDER BY id DESC LIMIT 1',
        [idOrQcrawlId]
      )).rows[0];

  if (!requestIdRow) return null;

  const r = await pool_.query(
    `SELECT har_path, screenshot_path
     FROM failure_artifacts
     WHERE request_id = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [requestIdRow.id]
  );
  if (!r.rowCount) return null;
  return { harPath: r.rows[0].har_path, screenshotPath: r.rows[0].screenshot_path };
}

/**
 * Sweep expired failure artifacts. Returns count of deleted rows + file paths
 * (the caller is responsible for unlinking the files on disk).
 */
export async function sweepExpiredArtifacts() {
  const r = await getPool().query(`
    DELETE FROM failure_artifacts
    WHERE expires_at < NOW()
    RETURNING attempt_id, har_path, screenshot_path
  `);
  return r.rows;
}

/**
 * Aggregate metrics — used by /metrics.
 */
export async function aggregateLastHour() {
  const r = await getPool().query(`
    SELECT
      COUNT(*)::BIGINT                                 AS total,
      COUNT(*) FILTER (WHERE ok)::BIGINT               AS ok,
      COUNT(*) FILTER (WHERE captcha_detected)::BIGINT AS captcha,
      AVG(total_render_time_ms)::DOUBLE PRECISION      AS avg_ms,
      PERCENTILE_CONT(0.5)  WITHIN GROUP (ORDER BY total_render_time_ms) AS p50,
      PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY total_render_time_ms) AS p95,
      PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY total_render_time_ms) AS p99
    FROM request_log
    WHERE received_at > NOW() - INTERVAL '1 hour'
  `);
  return r.rows[0];
}

export async function closePostgres() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
