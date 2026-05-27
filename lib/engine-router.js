/**
 * Engine router + permanent-vs-transient classifier. Ported from Rust retry.rs.
 *
 * Locked v1.1 contract from qcrawl panel (2026-05-25/26):
 *   - 3 attempts max
 *   - Backoff: 500ms, 1500ms (linear)
 *   - timeout_seconds is total wall-clock budget across all attempts + backoff
 *   - Engine routing: Chromium attempt 1 -> Camoufox attempt 2+
 *   - 403 escalation (Option B): Chromium 403 -> exactly one Camoufox attempt
 *   - Transient: timeouts, 5xx, conn-reset, SERVFAIL, 408, 429, TLS handshake
 *   - Permanent: 4xx other than 408/429, NXDOMAIN, TLS cert-permanent
 *   - Firefox SEC_ERROR_* (Camoufox-side) explicitly mapped — fix for the gap
 *     found 2026-05-26 where SEC_ERROR_EXPIRED_CERTIFICATE fell through to
 *     generic 'error' and caused unnecessary retries.
 */

export const MAX_ATTEMPTS = 3;
export const BACKOFF_MS = [0, 500, 1500]; // index = attempt number - 1

export const VERDICT = Object.freeze({
  OK: 'ok',
  TRANSIENT: 'transient',
  PERMANENT: 'permanent',
  ESCALATE_403: 'escalate_403',
});

/**
 * Engine choice for attempt N (1-indexed).
 * Chromium first; Camoufox on retry. 403 escalation reuses attempt 2 = camoufox.
 */
export function engineForAttempt(n) {
  return n <= 1 ? 'chromium' : 'camoufox';
}

const PERMANENT_PATTERNS = [
  /nxdomain/i,
  /name_not_resolved/i,
  /err_name_not_resolved/i,
  /ns_error_unknown_host/i,
  /tls_permanent/i,
  /err_cert_authority_invalid/i,
  /err_cert_common_name_invalid/i,
  /err_cert_revoked/i,
  /err_bad_ssl_client_auth_cert/i,
  // Firefox cert-permanent (Camoufox-side)
  /sec_error_unknown_issuer/i,
  /sec_error_ca_cert_invalid/i,
  /sec_error_untrusted_issuer/i,
  /sec_error_revoked_certificate/i,
  /mozilla_pkix_error_self_signed_cert/i,
];

const TRANSIENT_PATTERNS = [
  /timeout/i,
  /^conn_reset/i,
  /connection_reset/i,
  /network_reset/i,
  /servfail/i,
  /tls_handshake/i,
  /err_ssl_protocol_error/i,
  /ssl_version_or_cipher_mismatch/i,
  /err_cert_date_invalid/i,
  // Firefox TLS-transient (Camoufox-side) — closes the SEC_ERROR_* gap
  /sec_error_expired_certificate/i,
  /sec_error_expired_issuer_certificate/i,
  /sec_error_ocsp_old_response/i,
  /ssl_error_bad_cert_domain/i,
  /^5xx/i,
  /^challenge$/i, // captcha-detected — surface to caller; treat as transient for retry semantics
];

/**
 * Classify a worker outcome into a retry verdict.
 *
 * @param {string} outcome    Worker-supplied outcome string (e.g. 'ok', '403', 'timeout', 'tls_handshake', raw error)
 * @param {number|null} statusCode  Upstream HTTP status, if any
 * @param {'camoufox'|'chromium'} engine Engine used for this attempt
 * @param {number} attempt    1-indexed attempt number
 * @returns {'ok'|'transient'|'permanent'|'escalate_403'}
 */
export function classify(outcome, statusCode, engine, attempt) {
  const o = String(outcome || '').toLowerCase();

  if (o === 'ok') return VERDICT.OK;

  // 403-escalation (Option B): only on first attempt, only on chromium, only on exactly 403
  if (attempt === 1 && engine === 'chromium') {
    const is403 = o === '403' || statusCode === 403;
    if (is403) return VERDICT.ESCALATE_403;
  }

  // Permanent — never worth a retry
  if (PERMANENT_PATTERNS.some(re => re.test(o))) return VERDICT.PERMANENT;
  if (typeof statusCode === 'number') {
    if (statusCode === 403 || statusCode === 451) return VERDICT.PERMANENT;
    if (statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429) {
      return VERDICT.PERMANENT;
    }
    if (statusCode >= 500 && statusCode < 600) return VERDICT.TRANSIENT;
    if (statusCode === 408 || statusCode === 429) return VERDICT.TRANSIENT;
  }

  if (TRANSIENT_PATTERNS.some(re => re.test(o))) return VERDICT.TRANSIENT;

  // Default: permanent. Safer than re-trying unknown errors forever.
  return VERDICT.PERMANENT;
}

/**
 * Backoff in ms before attempt N. attempt 1 = 0ms (no delay).
 */
export function backoffBefore(n) {
  if (n <= 1) return 0;
  return BACKOFF_MS[n - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1];
}
