/**
 * HTML → Markdown extraction at source.
 *
 * Two-stage pipeline:
 *   1. @mozilla/readability extracts the article body (drops nav/ads/sidebars)
 *   2. turndown converts the clean article HTML to Markdown
 *
 * Falls back to converting the full HTML if Readability can't identify an article.
 *
 * Source repos:
 *   - https://github.com/mozilla/readability (Apache-2.0, the actual Mozilla one used by Firefox Reader View)
 *   - https://github.com/mixmark-io/turndown (MIT, ~9k stars, mature)
 *   - https://github.com/jsdom/jsdom (MIT, peer dep for Readability)
 *
 * Returns:
 * {
 *   markdown: string,
 *   title: string|null,
 *   byline: string|null,
 *   excerpt: string|null,
 *   length: number,       // word count of extracted text
 *   site_name: string|null,
 *   readable: boolean,    // true if Readability extracted a real article
 * }
 */

import { Readability, isProbablyReaderable } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import TurndownService from 'turndown';

// Configure turndown — output GitHub-flavored markdown, drop noise
const turndown = new TurndownService({
  headingStyle: 'atx',
  hr: '---',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '_',
  fence: '```',
  linkStyle: 'inlined',
});

// Strip script/style/noscript/iframe noise — defense in depth (readability also strips these)
turndown.remove(['script', 'style', 'noscript', 'iframe', 'svg', 'form']);

// Preserve <pre><code> blocks as fenced code
turndown.addRule('fencedCodeBlock', {
  filter: (node) => node.nodeName === 'PRE' && node.firstChild && node.firstChild.nodeName === 'CODE',
  replacement: (content, node) => {
    const lang = (node.firstChild.className || '').match(/language-(\w+)/)?.[1] || '';
    const code = node.firstChild.textContent || '';
    return `\n\n\`\`\`${lang}\n${code.replace(/\n$/, '')}\n\`\`\`\n\n`;
  },
});

/**
 * Convert HTML to markdown using Readability + Turndown.
 * @param {string} html  Full page HTML
 * @param {string} [url] Page URL (helps Readability resolve relatives)
 * @returns {object}
 */
export function htmlToMarkdown(html, url) {
  if (!html || typeof html !== 'string') {
    return {
      markdown: '', title: null, byline: null, excerpt: null,
      length: 0, site_name: null, readable: false,
    };
  }

  let dom;
  try {
    dom = new JSDOM(html, { url: url || 'https://example.com/' });
  } catch (err) {
    // jsdom parse failure — return raw turndown of the input
    return {
      markdown: safeTurndown(html),
      title: null, byline: null, excerpt: null,
      length: 0, site_name: null, readable: false,
    };
  }

  const doc = dom.window.document;
  const readerable = (() => {
    try { return isProbablyReaderable(doc); } catch { return false; }
  })();

  // Try Readability first
  let article = null;
  if (readerable) {
    try {
      article = new Readability(doc).parse();
    } catch {
      article = null;
    }
  }

  if (article && article.content) {
    const md = safeTurndown(article.content);
    return {
      markdown: md,
      title: article.title || null,
      byline: article.byline || null,
      excerpt: article.excerpt || null,
      length: article.length || 0,
      site_name: article.siteName || null,
      readable: true,
    };
  }

  // Fallback: convert <body> directly. Filter common chrome (nav/footer) first.
  for (const selector of ['nav', 'footer', 'aside', '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]']) {
    for (const el of doc.querySelectorAll(selector)) el.remove();
  }
  const body = doc.body ? doc.body.innerHTML : html;
  return {
    markdown: safeTurndown(body),
    title: doc.title || null,
    byline: null,
    excerpt: null,
    length: (doc.body && doc.body.textContent || '').trim().split(/\s+/).filter(Boolean).length,
    site_name: null,
    readable: false,
  };
}

function safeTurndown(html) {
  try {
    return turndown.turndown(html).trim();
  } catch (err) {
    return '';
  }
}
