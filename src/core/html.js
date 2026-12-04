import { normalizeUrl } from './util.js';

/**
 * Exact-case named HTML entities (German/European diacritics, punctuation, symbols).
 * Case-sensitive entries (like Auml vs auml) are looked up before lowercase fallback.
 * @type {Record<string, string>}
 */
const NAMED_ENTITIES = {
  // Core XML/HTML
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  commat: '@',
  sol: '/',
  bsol: '\\',
  num: '#',
  percnt: '%',
  plus: '+',
  equals: '=',
  colon: ':',
  semi: ';',

  // Whitespace & invisible
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hairsp: ' ',
  shy: '',
  zwnj: '',
  zwj: '',

  // Dashes, quotes & punctuation
  ndash: '–',
  mdash: '—',
  minus: '−',
  hyphen: '-',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  sbquo: '‚',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  laquo: '«',
  raquo: '»',
  lsaquo: '‹',
  rsaquo: '›',
  bull: '•',
  middot: '·',
  sect: '§',
  para: '¶',
  dagger: '†',
  Dagger: '‡',
  iexcl: '¡',
  iquest: '¿',

  // Symbols, currency & math
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  curren: '¤',
  times: '×',
  divide: '÷',
  plusmn: '±',
  micro: 'µ',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  sup1: '¹',
  sup2: '²',
  sup3: '³',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',

  // German umlauts & sharp s
  auml: 'ä',
  Auml: 'Ä',
  ouml: 'ö',
  Ouml: 'Ö',
  uuml: 'ü',
  Uuml: 'Ü',
  szlig: 'ß',

  // Western / Northern / Central European accented letters
  aacute: 'á',
  Aacute: 'Á',
  agrave: 'à',
  Agrave: 'À',
  acirc: 'â',
  Acirc: 'Â',
  atilde: 'ã',
  Atilde: 'Ã',
  aring: 'å',
  Aring: 'Å',
  aelig: 'æ',
  AElig: 'Æ',
  ccedil: 'ç',
  Ccedil: 'Ç',
  eacute: 'é',
  Eacute: 'É',
  egrave: 'è',
  Egrave: 'È',
  ecirc: 'ê',
  Ecirc: 'Ê',
  euml: 'ë',
  Euml: 'Ë',
  iacute: 'í',
  Iacute: 'Í',
  igrave: 'ì',
  Igrave: 'Ì',
  icirc: 'î',
  Icirc: 'Î',
  iuml: 'ï',
  Iuml: 'Ï',
  ntilde: 'ñ',
  Ntilde: 'Ñ',
  oacute: 'ó',
  Oacute: 'Ó',
  ograve: 'ò',
  Ograve: 'Ò',
  ocirc: 'ô',
  Ocirc: 'Ô',
  otilde: 'õ',
  Otilde: 'Õ',
  oslash: 'ø',
  Oslash: 'Ø',
  oelig: 'œ',
  OElig: 'Œ',
  uacute: 'ú',
  Uacute: 'Ú',
  ugrave: 'ù',
  Ugrave: 'Ù',
  ucirc: 'û',
  Ucirc: 'Û',
  yacute: 'ý',
  Yacute: 'Ý',
  yuml: 'ÿ',
  Yuml: 'Ÿ',
  scaron: 'š',
  Scaron: 'Š',
  eth: 'ð',
  ETH: 'Ð',
  thorn: 'þ',
  THORN: 'Þ',
};

/**
 * Case-insensitive fallback map for ASCII/punctuation entities often uppercased in legacy HTML.
 * @type {Record<string, string>}
 */
const CASE_INSENSITIVE_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  shy: '',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
};

/**
 * HTML5 Windows-1252 C1 control-range character reference replacements (0x80..0x9F).
 * @type {Record<number, string>}
 */
const WIN1252_CODEPOINTS = {
  0x80: '€',
  0x82: '‚',
  0x83: 'ƒ',
  0x84: '„',
  0x85: '…',
  0x86: '†',
  0x87: '‡',
  0x88: 'ˆ',
  0x89: '‰',
  0x8a: 'Š',
  0x8b: '‹',
  0x8c: 'Œ',
  0x8e: 'Ž',
  0x91: '‘',
  0x92: '’',
  0x93: '“',
  0x94: '”',
  0x95: '•',
  0x96: '–',
  0x97: '—',
  0x98: '˜',
  0x99: '™',
  0x9a: 'š',
  0x9b: '›',
  0x9c: 'œ',
  0x9e: 'ž',
  0x9f: 'Ÿ',
};

const ENTITY_RE = /&(?:#[xX]([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z][a-zA-Z0-9]{1,12}));/g;

const DROP_TAGS = ['script', 'style', 'noscript', 'svg', 'template'];

const BLOCK_TAGS =
  'address|article|aside|blockquote|br|caption|dd|details|dialog|div|dl|dt|' +
  'fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|' +
  'pre|section|summary|table|tbody|td|tfoot|th|thead|title|tr|ul';

const BLOCK_TAG_RE = new RegExp(`<\\/?(?:${BLOCK_TAGS})\\b[^>]*>`, 'gi');

const ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

const SKIP_LINK_SCHEME_RE = /^(?:javascript|data|blob|vbscript|about):/i;

/**
 * Safely convert a numeric code point to a string, handling surrogates and C1 codes.
 * @param {number} code
 * @param {string} fallback
 * @returns {string}
 */
function safeFromCodePoint(code, fallback) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return fallback;
  if (code >= 0xd800 && code <= 0xdfff) return fallback;
  if (WIN1252_CODEPOINTS[code] !== undefined) return WIN1252_CODEPOINTS[code];
  if (code === 0xa0) return ' ';
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

/**
 * Decode common named HTML entities (including German/European umlauts, dashes, and spaces)
 * as well as decimal and hexadecimal numeric character references in a single pass.
 * @param {string | null | undefined} str
 * @returns {string}
 */
export function decodeEntities(str) {
  if (str === null || str === undefined) return '';
  const input = String(str);
  if (!input.includes('&')) return input;

  return input.replace(ENTITY_RE, (match, hex, dec, named) => {
    if (hex !== undefined) {
      return safeFromCodePoint(parseInt(hex, 16), match);
    }
    if (dec !== undefined) {
      return safeFromCodePoint(parseInt(dec, 10), match);
    }
    if (named !== undefined) {
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, named)) {
        return NAMED_ENTITIES[named];
      }
      const lower = named.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(CASE_INSENSITIVE_ENTITIES, lower)) {
        return CASE_INSENSITIVE_ENTITIES[lower];
      }
    }
    return match;
  });
}

/**
 * Parse HTML tag attributes into a lowercased key-value map.
 * @param {string} raw
 * @returns {Record<string, string>}
 */
export function parseAttributes(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!raw || typeof raw !== 'string') return out;
  ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ATTR_RE.exec(raw))) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    if (!Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Remove HTML comments and dropped non-visible elements (script, style, noscript, svg, template).
 * @param {string} html
 * @param {readonly string[]} [tags=DROP_TAGS]
 * @returns {string}
 */
export function stripNonContent(html, tags = DROP_TAGS) {
  if (!html || typeof html !== 'string') return '';
  let s = html.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ');
  for (const tag of tags) {
    s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), ' ');
    // Drop unclosed trailing block tags (e.g. truncated responses)
    s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`, 'i'), ' ');
  }
  return s;
}

/**
 * Convert raw HTML to clean plain text.
 * Drops `<script>`, `<style>`, `<noscript>`, `<svg>`, and `<template>` blocks,
 * preserves line breaks around block-level tags, strips zero-width characters,
 * decodes HTML entities, and collapses excess whitespace.
 * @param {string | null | undefined} html
 * @param {{ maxChars?: number }} [options]
 * @returns {string}
 */
export function htmlToText(html, options = {}) {
  if (!html || typeof html !== 'string') return '';

  let s = stripNonContent(html, DROP_TAGS);
  s = s.replace(BLOCK_TAG_RE, '\n');
  // Replace remaining inline tags with spaces so adjacent inline elements do not weld together.
  s = s.replace(/<[^>]*>/g, ' ');
  // Strip stray unclosed tag fragment at EOF.
  s = s.replace(/<[^>]*$/, ' ');

  s = decodeEntities(s).replace(ZERO_WIDTH_RE, '');
  s = s.replace(/\r\n?/g, '\n');

  const lines = [];
  let pendingBlank = false;
  for (const rawLine of s.split('\n')) {
    const cleaned = rawLine
      .replace(/[ \t\f\v\u00a0]+/g, ' ')
      .replace(/ +([,;:!?])(?=\s|$)/g, '$1')
      .trim();
    if (!cleaned) {
      pendingBlank = true;
      continue;
    }
    if (pendingBlank && lines.length > 0) {
      lines.push('');
    }
    pendingBlank = false;
    lines.push(cleaned);
  }

  let out = lines.join('\n').trim();

  const maxChars = options?.maxChars;
  if (typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0 && out.length > maxChars) {
    const limit = Math.floor(maxChars);
    const slice = out.slice(0, limit);
    const brk = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('\n'));
    out = (brk > limit * 0.8 ? slice.slice(0, brk) : slice).trimEnd();
  }

  return out;
}

/**
 * @typedef {object} PageMeta
 * @property {string | null} title
 * @property {string | null} description
 * @property {string | null} canonical
 * @property {string | null} lang
 * @property {string | null} ogSiteName
 * @property {string | null} ogTitle
 * @property {string | null} ogDescription
 */

/**
 * Clean a metadata string value.
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
function cleanMetaValue(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = decodeEntities(String(raw))
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

/**
 * Extract document metadata (`<title>`, meta description, canonical link, html lang, OpenGraph).
 * @param {string | null | undefined} html
 * @returns {PageMeta}
 */
export function extractMeta(html) {
  /** @type {PageMeta} */
  const meta = {
    title: null,
    description: null,
    canonical: null,
    lang: null,
    ogSiteName: null,
    ogTitle: null,
    ogDescription: null,
  };
  if (!html || typeof html !== 'string') return meta;

  // Strip comments and scripts so commented-out or JS-template tags are ignored.
  const cleanHtml = stripNonContent(html, ['script', 'style', 'template']);

  const htmlTagMatch = cleanHtml.match(/<html\b([^>]*)>/i);
  if (htmlTagMatch) {
    const attrs = parseAttributes(htmlTagMatch[1]);
    meta.lang = cleanMetaValue(attrs.lang || attrs['xml:lang']);
  }

  const titleMatch = cleanHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  if (titleMatch) {
    meta.title = cleanMetaValue(titleMatch[1].replace(/<[^>]*>/g, ' '));
  }

  const metaRe = /<meta\b([^>]*)>/gi;
  let m;
  while ((m = metaRe.exec(cleanHtml))) {
    const attrs = parseAttributes(m[1]);
    const key = (attrs.property || attrs.name || '').toLowerCase().trim();
    const content = cleanMetaValue(attrs.content);
    if (!key || !content) continue;

    if (key === 'description' && !meta.description) {
      meta.description = content;
    } else if (key === 'og:site_name' && !meta.ogSiteName) {
      meta.ogSiteName = content;
    } else if (key === 'og:title' && !meta.ogTitle) {
      meta.ogTitle = content;
    } else if (key === 'og:description' && !meta.ogDescription) {
      meta.ogDescription = content;
    }
  }

  const linkRe = /<link\b([^>]*)>/gi;
  while ((m = linkRe.exec(cleanHtml))) {
    const attrs = parseAttributes(m[1]);
    const relTokens = (attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (relTokens.includes('canonical') && attrs.href && !meta.canonical) {
      meta.canonical = cleanMetaValue(attrs.href);
    }
  }

  return meta;
}

/**
 * @typedef {object} ExtractedLink
 * @property {string} href
 * @property {string} text
 * @property {string} rel
 */

/**
 * Extract readable anchor text from the inner HTML of an `<a>` tag, falling back
 * to `aria-label`, `title`, or inner `<img alt>` for icon-only links.
 * @param {string} innerHtml
 * @param {Record<string, string>} attrs
 * @returns {string}
 */
function extractAnchorText(innerHtml, attrs) {
  const withoutSvg = innerHtml
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  const visible = decodeEntities(withoutSvg)
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (visible) return visible;

  const aria = cleanMetaValue(attrs['aria-label'] || attrs.title);
  if (aria) return aria;

  const imgMatch = innerHtml.match(/<img\b([^>]*)>/i);
  if (imgMatch) {
    const imgAttrs = parseAttributes(imgMatch[1]);
    const alt = cleanMetaValue(imgAttrs.alt || imgAttrs.title);
    if (alt) return alt;
  }

  return '';
}

/**
 * Extract `<a href>` links from HTML, resolving relative URLs against `baseUrl`.
 * Preserves `mailto:` and `tel:` links as raw hrefs and normalizes `http:`/`https:` links.
 * @param {string | null | undefined} html
 * @param {string} [baseUrl]
 * @returns {ExtractedLink[]}
 */
export function extractLinks(html, baseUrl) {
  if (!html || typeof html !== 'string') return [];

  const cleanHtml = stripNonContent(html, ['script', 'style', 'template']);
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;

  /** @type {Map<string, ExtractedLink>} */
  const byKey = new Map();
  let match;
  let count = 0;

  while ((match = anchorRe.exec(cleanHtml))) {
    if (count++ > 15000) break;
    const attrs = parseAttributes(match[1]);
    const rawHref = decodeEntities(attrs.href || '').replace(ZERO_WIDTH_RE, '').trim();
    if (!rawHref || rawHref.startsWith('#') || SKIP_LINK_SCHEME_RE.test(rawHref)) continue;

    let href;
    let key;
    if (/^(?:mailto|tel):/i.test(rawHref)) {
      href = rawHref;
      key = rawHref.toLowerCase();
    } else {
      const normalized = normalizeUrl(rawHref, baseUrl);
      if (!normalized) continue;
      href = normalized;
      try {
        const u = new URL(normalized);
        // Case-insensitive scheme+host, preserve path/query case
        key = `${u.protocol}//${u.host.toLowerCase()}${u.pathname}${u.search}`;
      } catch {
        key = normalized;
      }
    }

    const text = extractAnchorText(match[2] || '', attrs);
    const rel = decodeEntities(attrs.rel || '').replace(/\s+/g, ' ').trim().toLowerCase();

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { href, text, rel });
    } else {
      if (!existing.text && text) existing.text = text;
      if (rel) {
        const merged = new Set([...existing.rel.split(/\s+/), ...rel.split(/\s+/)].filter(Boolean));
        existing.rel = [...merged].join(' ');
      }
    }
  }

  return [...byKey.values()];
}
