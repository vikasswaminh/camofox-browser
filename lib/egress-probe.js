/**
 * Server-side egress IP probe through a per-request proxy.
 *
 * Uses Node 22's built-in undici ProxyAgent (no extra dep). Hits BD's free
 * geo test endpoint (~1 KB JSON) which returns the actual exit IP.
 *
 * Cached per proxy_url for 60s — proxy exit IPs are stable for sticky sessions
 * and slowly rotating for true round-robin, so 60s is a safe TTL.
 *
 * Total cost: ~200-500 ms first call per proxy, then 0 ms cached.
 *
 * On any failure (network, parse, timeout): returns null and the caller
 * should fall back to the boot egress IP.
 */

import { ProxyAgent, request as undiciRequest } from 'undici';

// api.ipify.org returns {"ip":"X.X.X.X"} — free, no auth, no rate limits for
// our volume. BD's own mygeo.json endpoint omits the top-level IP field.
const PROBE_URL = 'https://api.ipify.org/?format=json';
const PROBE_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 60_000;

const cache = new Map(); // proxy_url -> { ip, expiresAt }

export async function probeEgressIp(proxyUrl) {
  if (!proxyUrl) return null;
  const now = Date.now();
  const hit = cache.get(proxyUrl);
  if (hit && hit.expiresAt > now) return hit.ip;

  let ip = null;
  try {
    // ProxyAgent supports http/https proxy URLs with embedded user:pass.
    // requestTls.rejectUnauthorized=false matches our ignore_https_errors
    // policy when proxying through residential providers that MITM TLS.
    const agent = new ProxyAgent({
      uri: proxyUrl,
      requestTls: { rejectUnauthorized: false },
      connectTimeout: 5000,
    });
    const { statusCode, body } = await undiciRequest(PROBE_URL, {
      dispatcher: agent,
      headersTimeout: PROBE_TIMEOUT_MS,
      bodyTimeout: PROBE_TIMEOUT_MS,
    });
    if (statusCode >= 200 && statusCode < 300) {
      const text = await body.text();
      const parsed = JSON.parse(text);
      ip = parsed.ip || null;
    } else {
      await body.dump?.();
    }
  } catch (err) {
    // Best-effort probe — null result will fall back to boot egress IP.
    ip = null;
  }

  cache.set(proxyUrl, { ip, expiresAt: now + CACHE_TTL_MS });
  return ip;
}

/** Reset cache — used by tests. */
export function _resetEgressCache() {
  cache.clear();
}
