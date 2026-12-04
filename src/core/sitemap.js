import { normalizeUrl, registrableHost } from './util.js';

const DEFAULT_SITEMAP_PATHS = [
  '/sitemap.xml',
  '/sitemap_index.xml',
  '/sitemap-index.xml',
  '/wp-sitemap.xml',
];

const NON_HTML_EXTENSION_RE =
  /\.(?:pdf|jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|mp4|webm|mov|avi|mp3|wav|ogg|m4a|zip|tar|gz|rar|7z|css|js|mjs|cjs|json|xml|rss|atom|woff2?|ttf|eot|otf|docx?|xlsx?|pptx?|csv|txt|exe|dmg|apk)$/i;

const HOMEPAGE_PATH_RE = /^\/?(?:index\.(?:html?|php|aspx?|jsp))?$/i;

const LOCALE_SEGMENT_RE = /^(?:[a-z]{2}(?:-[a-z]{2})?)$/i;

const POSITIVE_TIERS = [
  {
    score: 100,
    re: /(?:^|[-_/])(?:contact|contact-us|kontakt|get-in-touch|reach-us|enquiry|enquiries|inquiries|anfrage|sprechzeiten)(?:[-_/]|$)/i,
  },
  {
    score: 95,
    re: /(?:^|[-_/])(?:impressum|imprint|legal-notice|mentions-legales)(?:[-_/]|$)/i,
  },
  {
    score: 85,
    re: /(?:^|[-_/])(?:about|about-us|ueber-uns|uber-uns|who-we-are|our-story|wir-ueber-uns|company|profile|mission)(?:[-_/]|$)/i,
  },
  {
    score: 80,
    re: /(?:^|[-_/])(?:team|our-team|meet-the-team|staff|people|leadership|founders|management|board|mitarbeiter|ansprechpartner|partners?)(?:[-_/]|$)/i,
  },
  {
    score: 75,
    re: /(?:^|[-_/])(?:locations?|find-us|visit|visit-us|directions|branches|offices?|standorte?|anfahrt|filialen|opening-hours|oeffnungszeiten)(?:[-_/]|$)/i,
  },
  {
    score: 65,
    re: /(?:^|[-_/])(?:social|socials|social-media|follow|connect|community|adopt|adoption|rehoming|support|donate|help|volunteer|vermittlung|tiervermittlung|spenden|helfen)(?:[-_/]|$)/i,
  },
  {
    score: 20,
    re: /(?:^|[-_/])(?:services|leistungen|faq|info)(?:[-_/]|$)/i,
  },
];

const ASSET_OR_CMS_PENALTY_RE =
  /(?:^|\/)(?:wp-content|wp-includes|wp-admin|wp-json|assets|static|uploads|cdn-cgi|feed|rss|amp)(?:\/|$)/i;

const ECOMMERCE_PENALTY_RE =
  /(?:^|\/)(?:cart|checkout|basket|warenkorb|kasse|my-account|account|login|register|signup|signin|wishlist|orders?|products?|produkte?|item|sku)(?:\/|$)/i;

const EDITORIAL_PENALTY_RE =
  /(?:^|\/)(?:blog|news|aktuelles|presse|press|articles?|posts?|tags?|categor(?:y|ies)|kategorie|archives?|author|search)(?:\/|$)/i;

const DATE_ARCHIVE_PENALTY_RE = /\/\d{4}\/\d{2}(?:\/|$)/;

const LEGAL_BOILERPLATE_PENALTY_RE =
  /(?:^|[-_/])(?:privacy|privacy-policy|datenschutz|cookie|cookies|cookie-policy|terms|terms-of-service|terms-and-conditions|agb|disclaimer|gdpr|accessibility-statement)(?:[-_/]|$)/i;

const IMPRINT_RE = /(?:^|[-_/])(?:impressum|imprint)(?:[-_/]|$)/i;

/**
 * @typedef {object} ParsedSitemap
 * @property {boolean} isIndex
 * @property {string[]} urls
 */

/**
 * @typedef {object} DiscoverSitemapOptions
 * @property {number} [maxUrls=2000]
 * @property {number} [maxIndexes=3]
 * @property {string[]} [robotsSitemaps=[]]
 */

/**
 * Unescape standard XML entities found inside `<loc>` elements.
 * @param {string} raw
 * @returns {string}
 */
function unescapeXml(raw) {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");
}

/**
 * Decode URI pathname and fold German umlauts/diacritics to ASCII for matching.
 * @param {string} pathname
 * @returns {string}
 */
function normalizePathForScoring(pathname) {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Keep raw pathname if percent-encoding is malformed.
  }
  return decoded
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Check whether a URL points to a non-HTML binary/static asset by file extension.
 * @param {string} pathname
 * @returns {boolean}
 */
function isNonHtmlAssetPath(pathname) {
  return NON_HTML_EXTENSION_RE.test(pathname);
}

/**
 * Check whether a parsed URL represents the homepage (`/` or `/index.html` without query).
 * @param {URL} parsed
 * @returns {boolean}
 */
function isHomepageUrl(parsed) {
  return HOMEPAGE_PATH_RE.test(parsed.pathname) && !parsed.search;
}

/**
 * Canonical deduplication key for a URL (treats `/contact` and `/contact/` identically).
 * @param {URL} parsed
 * @returns {string}
 */
function canonicalPageKey(parsed) {
  const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
  const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
  return `${host}${cleanPath}${parsed.search}`;
}

/**
 * Determine a diversity bucket key for a path (skipping leading 2-letter locale prefixes).
 * @param {string} normalizedPath
 * @returns {string}
 */
function diversityBucket(normalizedPath) {
  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length === 0) return '';
  if (segments.length >= 2 && LOCALE_SEGMENT_RE.test(segments[0])) {
    return segments[1];
  }
  return segments[0];
}

/**
 * Parse a sitemap XML document (`<urlset>` or `<sitemapindex>`), handling XML namespaces,
 * CDATA blocks, and entity escaping.
 *
 * @param {string | null | undefined} xml
 * @returns {ParsedSitemap}
 */
export function parseSitemapXml(xml) {
  if (!xml || typeof xml !== 'string') {
    return { isIndex: false, urls: [] };
  }

  const hasSitemapRoot = /<(?:[a-z0-9_-]+:)?(?:urlset|sitemapindex)(?:\s|>)/i.test(xml);
  if (!hasSitemapRoot) {
    return { isIndex: false, urls: [] };
  }

  const isIndex = /<(?:[a-z0-9_-]+:)?sitemapindex(?:\s|>)/i.test(xml);
  const locRe = /<(?:[a-z0-9_-]+:)?loc(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?loc>/gi;

  const seen = new Set();
  /** @type {string[]} */
  const urls = [];

  for (const match of xml.matchAll(locRe)) {
    let raw = match[1].trim();
    if (!raw) continue;

    const cdata = raw.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i);
    if (cdata) raw = cdata[1].trim();

    const unescaped = unescapeXml(raw).trim();
    const normalized = normalizeUrl(unescaped);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    urls.push(normalized);
  }

  return { isIndex, urls };
}

/**
 * Score a candidate subpage URL for business/organization contact and identity discovery.
 *
 * High positive scores go to contact, legal imprint, about, team, location, social,
 * adoption, and support pages (English & German). Strong negative scores penalize
 * blog/news/taxonomy archives, e-commerce carts/products, legal boilerplate
 * (privacy/cookie/terms), CMS asset directories, and non-HTML files.
 *
 * @param {string} url
 * @returns {number}
 */
export function scoreSubpageUrl(url) {
  const normalized = normalizeUrl(url);
  if (!normalized) return -1000;

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return -1000;
  }

  const rawPath = parsed.pathname || '/';
  if (isNonHtmlAssetPath(rawPath)) {
    return ASSET_OR_CMS_PENALTY_RE.test(rawPath) ? -230 : -120;
  }

  const path = normalizePathForScoring(rawPath);
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0) return 0;

  let penalty = 0;
  if (ASSET_OR_CMS_PENALTY_RE.test(path)) penalty -= 110;
  if (ECOMMERCE_PENALTY_RE.test(path)) penalty -= 90;
  if (EDITORIAL_PENALTY_RE.test(path)) penalty -= 85;
  if (DATE_ARCHIVE_PENALTY_RE.test(path)) penalty -= 50;
  if (LEGAL_BOILERPLATE_PENALTY_RE.test(path) && !IMPRINT_RE.test(path)) {
    penalty -= 90;
  }

  // If the URL sits inside a penalized container (blog/news/cart/product/privacy/wp-content),
  // do not award high-value contact/about bonuses (e.g. /blog/how-to-contact-us).
  let positive = 0;
  if (penalty === 0) {
    for (const tier of POSITIVE_TIERS) {
      if (tier.re.test(path)) {
        positive = tier.score;
        break;
      }
    }
  }

  let depthAdjust = 0;
  if (penalty === 0) {
    if (segments.length === 1) depthAdjust = 10;
    else if (segments.length === 2) depthAdjust = 5;
    else if (segments.length >= 4) depthAdjust = -8 * (segments.length - 3);
  } else if (segments.length >= 4) {
    depthAdjust = -4 * (segments.length - 3);
  }

  const queryPenalty = parsed.search ? -15 : 0;

  return positive + penalty + depthAdjust + queryPenalty;
}

/**
 * Score a child sitemap URL inside a `<sitemapindex>` so page sitemaps are fetched
 * before blog-post, product, or media sitemaps.
 * @param {string} url
 * @returns {number}
 */
function scoreChildSitemap(url) {
  const lower = url.toLowerCase();
  if (/page|main|static|site|core/.test(lower)) return 3;
  if (/post|blog|news|product|category|tag|archive|author|image|video|media|attachment/.test(lower)) {
    return -2;
  }
  return 0;
}

/**
 * Invoke either a `Fetcher` instance (`fetcher.fetch`) or a compatible fetch function.
 * @param {any} fetcher
 * @param {string} url
 * @returns {Promise<{ ok?: boolean, html?: string } | null>}
 */
async function fetchSitemapDocument(fetcher, url) {
  if (!fetcher) return null;
  try {
    if (typeof fetcher.fetch === 'function') {
      return await fetcher.fetch(url, { allowBrowser: false, allowFirecrawl: false });
    }
    if (typeof fetcher === 'function') {
      return await fetcher(url, { allowBrowser: false, allowFirecrawl: false });
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Discover same-site URLs from sitemaps advertised in `robots.txt` and common
 * default sitemap locations (`/sitemap.xml`, `/sitemap_index.xml`, `/sitemap-index.xml`,
 * `/wp-sitemap.xml`). Supports nested `<sitemapindex>` up to depth 1.
 *
 * @param {string} origin
 * @param {{ fetch: (url: string, opts?: any) => Promise<any> } | ((url: string, opts?: any) => Promise<any>)} fetcher
 * @param {DiscoverSitemapOptions} [opts]
 * @returns {Promise<string[]>}
 */
export async function discoverSitemapUrls(origin, fetcher, opts = {}) {
  const maxUrls = Number.isFinite(opts?.maxUrls) && opts.maxUrls > 0 ? opts.maxUrls : 2000;
  const maxIndexes =
    Number.isFinite(opts?.maxIndexes) && opts.maxIndexes > 0 ? opts.maxIndexes : 3;
  const robotsSitemaps = Array.isArray(opts?.robotsSitemaps) ? opts.robotsSitemaps : [];

  const normalizedOrigin = normalizeUrl(origin);
  if (!normalizedOrigin) return [];

  let originRoot;
  try {
    originRoot = new URL(normalizedOrigin).origin;
  } catch {
    return [];
  }

  const targetHost = registrableHost(originRoot);
  if (!targetHost) return [];

  const visitedSitemaps = new Set();
  const seenUrls = new Set();
  /** @type {string[]} */
  const urls = [];

  /**
   * @param {string} sitemapUrl
   * @param {number} depth
   */
  const absorb = async (sitemapUrl, depth) => {
    if (urls.length >= maxUrls) return;
    const norm = normalizeUrl(sitemapUrl, originRoot);
    if (!norm || visitedSitemaps.has(norm)) return;
    if (registrableHost(norm) !== targetHost) return;
    visitedSitemaps.add(norm);

    const res = await fetchSitemapDocument(fetcher, norm);
    const xml = res?.ok && typeof res.html === 'string' ? res.html : '';
    if (!xml) return;

    const parsed = parseSitemapXml(xml);
    if (parsed.urls.length === 0) return;

    if (parsed.isIndex) {
      if (depth >= 1) return;
      const children = parsed.urls
        .filter((child) => registrableHost(child) === targetHost && !visitedSitemaps.has(child))
        .sort((a, b) => scoreChildSitemap(b) - scoreChildSitemap(a))
        .slice(0, maxIndexes);

      for (const child of children) {
        if (urls.length >= maxUrls) break;
        await absorb(child, depth + 1);
      }
      return;
    }

    for (const candidate of parsed.urls) {
      if (urls.length >= maxUrls) break;
      if (registrableHost(candidate) !== targetHost) continue;
      if (seenUrls.has(candidate)) continue;
      seenUrls.add(candidate);
      urls.push(candidate);
    }
  };

  // 1. Try sitemaps declared in robots.txt first.
  for (const sm of robotsSitemaps) {
    if (urls.length >= maxUrls) break;
    await absorb(sm, 0);
  }

  // 2. If robots.txt yielded no URLs, probe common default sitemap endpoints.
  if (urls.length === 0) {
    for (const suffix of DEFAULT_SITEMAP_PATHS) {
      await absorb(`${originRoot}${suffix}`, 0);
      if (urls.length > 0) break;
    }
  }

  return urls;
}

/**
 * Rank and select the top `maxPages` distinct high-value subpage URLs on the same
 * registrable host, excluding the homepage itself, non-HTML assets, and penalized noise.
 *
 * @param {Iterable<string>} urls
 * @param {string} origin
 * @param {{ maxPages?: number }} [options]
 * @returns {string[]}
 */
export function rankCandidateSubpages(urls, origin, { maxPages = 4 } = {}) {
  const limit = Number.isFinite(maxPages) && maxPages > 0 ? Math.floor(maxPages) : 0;
  if (limit === 0) return [];

  const normalizedOrigin = normalizeUrl(origin);
  if (!normalizedOrigin) return [];

  let originRoot;
  try {
    originRoot = new URL(normalizedOrigin).origin;
  } catch {
    return [];
  }

  const targetHost = registrableHost(originRoot);
  if (!targetHost) return [];

  const seenCanonical = new Set();
  /** @type {Array<{ url: string, score: number, pathLen: number, bucket: string }>} */
  const candidates = [];

  for (const raw of urls || []) {
    const norm = normalizeUrl(raw, originRoot);
    if (!norm) continue;
    if (registrableHost(norm) !== targetHost) continue;

    let parsed;
    try {
      parsed = new URL(norm);
    } catch {
      continue;
    }

    if (isHomepageUrl(parsed)) continue;
    if (isNonHtmlAssetPath(parsed.pathname)) continue;

    const key = canonicalPageKey(parsed);
    if (seenCanonical.has(key)) continue;
    seenCanonical.add(key);

    const score = scoreSubpageUrl(norm);
    if (score < 0) continue;

    const normalizedPath = normalizePathForScoring(parsed.pathname);
    candidates.push({
      url: norm,
      score,
      pathLen: parsed.pathname.length,
      bucket: diversityBucket(normalizedPath),
    });
  }

  if (candidates.length === 0) return [];

  // Greedy selection with a mild per-section diversity demotion so multiple
  // sub-URLs under one prefix (e.g. /contact/a, /contact/b) don't crowd out /about or /team.
  /** @type {string[]} */
  const selected = [];
  const usedBuckets = new Set();
  const remaining = [...candidates];

  while (selected.length < limit && remaining.length > 0) {
    let bestIdx = 0;
    let bestEffective = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      const effective =
        item.bucket && usedBuckets.has(item.bucket) ? item.score - 25 : item.score;
      const best = remaining[bestIdx];
      if (
        effective > bestEffective ||
        (effective === bestEffective && item.pathLen < best.pathLen) ||
        (effective === bestEffective && item.pathLen === best.pathLen && item.url < best.url)
      ) {
        bestEffective = effective;
        bestIdx = i;
      }
    }

    const [picked] = remaining.splice(bestIdx, 1);
    selected.push(picked.url);
    if (picked.bucket) usedBuckets.add(picked.bucket);
  }

  return selected;
}
