/**
 * In-page structured-data extractor.
 *
 * Pulls JSON-LD, OpenGraph, Twitter Card, and microdata from a rendered page.
 * Runs entirely inside the page via page.evaluate() — no server-side parsing.
 *
 * Returned shape:
 * {
 *   jsonld: [<parsed JSON-LD object>, ...],
 *   opengraph: {<og:* tags>},
 *   twitter:   {<twitter:* tags>},
 *   microdata: [<microdata item>, ...],
 *   meta: {title, description, canonical, lang, charset, robots, viewport}
 * }
 *
 * No external deps — extractor is a single self-contained JS string.
 */

const PAGE_EXTRACTOR = `(() => {
  const out = { jsonld: [], opengraph: {}, twitter: {}, microdata: [], meta: {} };

  // JSON-LD
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const t = s.textContent ? s.textContent.trim() : '';
      if (!t) continue;
      const parsed = JSON.parse(t);
      // JSON-LD can be a single object, an array, or @graph nested
      if (Array.isArray(parsed)) out.jsonld.push(...parsed);
      else if (parsed && parsed['@graph'] && Array.isArray(parsed['@graph'])) out.jsonld.push(...parsed['@graph']);
      else out.jsonld.push(parsed);
    } catch (_) {}
  }

  // OpenGraph + Twitter Cards
  for (const m of document.querySelectorAll('meta[property], meta[name]')) {
    const prop = m.getAttribute('property') || m.getAttribute('name') || '';
    const content = m.getAttribute('content');
    if (!content) continue;
    const lower = prop.toLowerCase();
    if (lower.startsWith('og:')) {
      const key = lower.slice(3);
      // OpenGraph supports arrays for some keys (og:image, og:video); collect as arrays
      if (out.opengraph[key] !== undefined) {
        if (!Array.isArray(out.opengraph[key])) out.opengraph[key] = [out.opengraph[key]];
        out.opengraph[key].push(content);
      } else {
        out.opengraph[key] = content;
      }
    } else if (lower.startsWith('twitter:')) {
      out.twitter[lower.slice(8)] = content;
    } else if (['description', 'robots', 'viewport', 'author', 'keywords'].includes(lower)) {
      out.meta[lower] = content;
    }
  }

  // Page-level meta
  out.meta.title = document.title || null;
  out.meta.lang = document.documentElement.lang || null;
  out.meta.charset = document.characterSet || null;
  const canonical = document.querySelector('link[rel="canonical"]');
  if (canonical) out.meta.canonical = canonical.getAttribute('href');

  // Microdata (schema.org via itemscope/itemtype/itemprop)
  // Walks each top-level itemscope and produces nested object
  function readItem(el) {
    const item = {};
    const type = el.getAttribute('itemtype');
    if (type) item['@type'] = type;
    for (const propEl of el.querySelectorAll('[itemprop]')) {
      // Skip props belonging to nested itemscopes other than this one
      if (propEl.closest('[itemscope]') !== el) continue;
      const name = propEl.getAttribute('itemprop');
      let val;
      if (propEl.hasAttribute('itemscope')) {
        val = readItem(propEl);
      } else if (propEl.tagName === 'META') {
        val = propEl.getAttribute('content');
      } else if (propEl.tagName === 'IMG' || propEl.tagName === 'AUDIO' || propEl.tagName === 'EMBED' ||
                 propEl.tagName === 'IFRAME' || propEl.tagName === 'SOURCE' || propEl.tagName === 'TRACK' ||
                 propEl.tagName === 'VIDEO') {
        val = propEl.getAttribute('src');
      } else if (propEl.tagName === 'A' || propEl.tagName === 'AREA' || propEl.tagName === 'LINK') {
        val = propEl.getAttribute('href');
      } else if (propEl.tagName === 'OBJECT') {
        val = propEl.getAttribute('data');
      } else if (propEl.tagName === 'DATA') {
        val = propEl.getAttribute('value');
      } else if (propEl.tagName === 'TIME') {
        val = propEl.getAttribute('datetime') || propEl.textContent.trim();
      } else {
        val = propEl.textContent.trim();
      }
      if (item[name] !== undefined) {
        if (!Array.isArray(item[name])) item[name] = [item[name]];
        item[name].push(val);
      } else {
        item[name] = val;
      }
    }
    return item;
  }
  for (const top of document.querySelectorAll('[itemscope]')) {
    if (top.parentElement && top.parentElement.closest('[itemscope]')) continue;
    out.microdata.push(readItem(top));
  }

  return out;
})()`;

/**
 * Extract structured data from a Playwright page.
 * Must be called after navigation completes; safe to call on partial pages.
 *
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{jsonld:Array, opengraph:Object, twitter:Object, microdata:Array, meta:Object}>}
 */
export async function extractStructuredData(page) {
  try {
    return await page.evaluate(PAGE_EXTRACTOR);
  } catch (err) {
    return {
      jsonld: [], opengraph: {}, twitter: {}, microdata: [],
      meta: { _extract_error: String(err.message || err).slice(0, 200) },
    };
  }
}
