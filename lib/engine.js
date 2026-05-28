/**
 * Engine abstraction for qbrowser.
 *
 * Single source of truth for browser launching. Both the upstream tab routes
 * and our v1 render handler call into this — no engine-specific code anywhere
 * else.
 *
 * Two engines: 'camoufox' (Firefox-based, native fingerprint spoofing) and
 * 'chromium' (Playwright Chromium with --no-sandbox + --disable-dev-shm-usage).
 *
 * Per-request proxy is split into Playwright's {server, username, password}
 * shape; embedded user:pass@ in URLs is silently dropped by Playwright
 * (verified 2026-05-26 with Bright Data).
 */

import { Camoufox, launchOptions } from 'camoufox-js';
import { firefox, chromium } from 'playwright-core';
import { normalizePlaywrightProxy } from './proxy.js';

export const ENGINES = Object.freeze(['camoufox', 'chromium']);

/**
 * Parse a full proxy URL (with embedded creds) into Playwright's split shape.
 * Returns undefined if proxyUrl is falsy.
 */
export function parseProxyUrl(proxyUrl) {
  if (!proxyUrl) return undefined;
  const u = new URL(proxyUrl);
  const server = `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`;
  const out = { server };
  if (u.username) out.username = decodeURIComponent(u.username);
  if (u.password) out.password = decodeURIComponent(u.password);
  return out;
}

/**
 * Launch a browser. Returns { browser, virtualDisplay?, engine }.
 *
 * @param {object} opts
 * @param {'camoufox'|'chromium'} opts.engine
 * @param {object|undefined} opts.proxy           Playwright proxy dict OR full URL string; parsed if string
 * @param {string|undefined}   opts.hostOS         Camoufox-only: 'windows'|'macos'|'linux'
 * @param {string|undefined}   opts.virtualDisplay Camoufox-only: Xvfb display id
 * @param {string|undefined}   opts.executablePath Camoufox-only: external binary
 * @param {boolean}            opts.humanize       Camoufox-only: cursor humanization, default true
 * @param {boolean}            opts.enableCache    Camoufox-only: page cache, default true
 */
export async function launchEngine(opts = {}) {
  const engine = opts.engine || 'camoufox';
  if (!ENGINES.includes(engine)) {
    throw new Error(`unknown engine: ${engine}`);
  }

  const proxy = typeof opts.proxy === 'string'
    ? parseProxyUrl(opts.proxy)
    : (opts.proxy || undefined);

  if (engine === 'chromium') {
    return {
      engine: 'chromium',
      browser: await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
        proxy,
      }),
    };
  }

  // camoufox path — defers to camoufox-js launchOptions() for stealth defaults
  const useVirtualDisplay = !!opts.virtualDisplay;
  const options = await launchOptions({
    executable_path: opts.executablePath,
    headless: useVirtualDisplay ? false : true,
    os: opts.hostOS,
    humanize: opts.humanize !== false,
    enable_cache: opts.enableCache !== false,
    proxy,
    geoip: !!proxy,
    virtual_display: opts.virtualDisplay,
  });
  options.proxy = normalizePlaywrightProxy(options.proxy);
  return {
    engine: 'camoufox',
    browser: await firefox.launch(options),
  };
}

/**
 * Recommended context options per engine. Centralizes the
 * ignore_https_errors-when-proxy-set decision (residential proxies do TLS
 * interception with their own root CA chain).
 */
export function contextOptionsForEngine({ engine, viewport, proxy }) {
  const opts = {};
  if (viewport) opts.viewport = viewport;
  if (proxy) {
    // Per-request proxy: applied at the context level since the warm browser
    // pool launched without proxy. Playwright supports per-context proxy on
    // Chromium (always) and Firefox/Camoufox (since 1.30+).
    opts.proxy = proxy;
    // Residential proxies typically intercept HTTPS with their own CA chain.
    opts.ignoreHTTPSErrors = true;
  }
  return opts;
}
