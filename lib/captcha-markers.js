/**
 * CAPTCHA detection — marker-based. Returns boolean only (we never solve).
 *
 * Validated marker list per CAPABILITIES.md. Ported from worker.py.
 */

const MARKERS = [
  'just a moment',
  'verify you are human',
  'checking your browser',
  'cf-challenge',
  'px-captcha',
  'datadome',
  'please enable javascript and cookies',
  'are you a robot',
  'request unsuccessful. incident id',
  'akamai',
  'imperva incident',
  'captcha',
  'cloudflare to restrict access',
  'unusual traffic from your computer',
];

/**
 * Detect captcha walls from page title + visible body text.
 *
 * @param {string|null|undefined} title
 * @param {string|null|undefined} bodyText  First ~1200 chars of document.body.innerText
 * @returns {boolean}
 */
export function detectCaptcha(title, bodyText) {
  const haystack = `${title || ''} ${bodyText || ''}`.toLowerCase();
  return MARKERS.some(m => haystack.includes(m));
}

export const CAPTCHA_MARKERS = MARKERS;
