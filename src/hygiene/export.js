import fs from 'node:fs';
import path from 'node:path';
import { registrableHost, safeJsonParse, uniqStrings } from '../core/util.js';
import { assessRecordQuality } from './quality.js';

/**
 * Canonical outreach-ready column order for flat exports.
 */
export const EXPORT_COLUMNS = Object.freeze([
  'id',
  'name',
  'category',
  'website',
  'instagram_handle',
  'instagram_url',
  'primary_email',
  'all_emails',
  'primary_phone',
  'all_phones',
  'facebook',
  'tiktok',
  'linkedin',
  'x_twitter',
  'youtube',
  'address',
  'city',
  'region',
  'postcode',
  'country',
  'lat',
  'lon',
  'source',
  'status',
  'quality_score',
  'pages_crawled',
  'enriched_at',
]);

/**
 * Reserved non-profile Instagram URL path segments.
 */
const IG_RESERVED_SEGMENTS = new Set([
  'p',
  'reel',
  'reels',
  'stories',
  'explore',
  'accounts',
  'about',
  'legal',
  'tv',
  'direct',
  'developer',
  'challenge',
  'sharer',
  'share',
]);

/**
 * @typedef {Object} SuppressionSets
 * @property {Iterable<string>} [suppressedEmails]
 * @property {Iterable<string>} [suppressedDomains]
 * @property {Iterable<string>} [suppressedPhones]
 *
 * @typedef {Object} FlatExportRow
 * @property {string} id
 * @property {string} name
 * @property {string} category
 * @property {string} website
 * @property {string} instagram_handle
 * @property {string} instagram_url
 * @property {string} primary_email
 * @property {string} all_emails
 * @property {string} primary_phone
 * @property {string} all_phones
 * @property {string} facebook
 * @property {string} tiktok
 * @property {string} linkedin
 * @property {string} x_twitter
 * @property {string} youtube
 * @property {string} address
 * @property {string} city
 * @property {string} region
 * @property {string} postcode
 * @property {string} country
 * @property {number | string} lat
 * @property {number | string} lon
 * @property {string} source
 * @property {string} status
 * @property {number} quality_score
 * @property {number} pages_crawled
 * @property {string} enriched_at
 */

/**
 * Strict RFC-4180 CSV field escaper with optional spreadsheet formula-injection
 * neutralization (`neutralizeFormulas: true` prefixes cells starting with
 * `=`, `+`, `-`, `@`, `\t`, or `\r` with a single quote).
 *
 * @param {any} value
 * @param {{ neutralizeFormulas?: boolean }} [options]
 * @returns {string}
 */
export function csvEscape(value, { neutralizeFormulas = false } = {}) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (neutralizeFormulas && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Normalize a phone number to a canonical digit string for suppression matching.
 * @param {string | null | undefined} phone
 * @returns {string}
 */
function normalizePhoneDigits(phone) {
  if (phone === null || phone === undefined) return '';
  let digits = String(phone).replace(/[^\d]/g, '');
  if (digits.startsWith('00') && digits.length > 10) {
    digits = digits.slice(2);
  }
  return digits;
}

/**
 * Normalize a domain or URL to lowercased host without leading `www.`.
 * @param {string | null | undefined} value
 * @returns {string}
 */
function normalizeDomain(value) {
  if (!value) return '';
  const raw = String(value).trim().toLowerCase();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw) || raw.includes('/')) {
    const h = registrableHost(raw);
    if (h) return h;
  }
  return raw.replace(/^www\./, '').replace(/\/.*$/, '');
}

/**
 * Build normalized lookup Sets from suppression iterables.
 * @param {SuppressionSets} [input]
 * @returns {{ emails: Set<string>, domains: Set<string>, phones: Set<string> }}
 */
function buildSuppressionLookup(input = {}) {
  /** @type {Set<string>} */
  const emails = new Set();
  /** @type {Set<string>} */
  const domains = new Set();
  /** @type {Set<string>} */
  const phones = new Set();

  for (const e of input.suppressedEmails || []) {
    const s = String(e || '').trim().toLowerCase();
    if (s) emails.add(s);
  }
  for (const d of input.suppressedDomains || []) {
    const norm = normalizeDomain(d);
    if (norm) {
      domains.add(norm);
      const reg = registrableHost(norm);
      if (reg) domains.add(reg);
    }
  }
  for (const p of input.suppressedPhones || []) {
    const s = String(p || '').trim();
    if (!s) continue;
    phones.add(s.toLowerCase());
    const digits = normalizePhoneDigits(s);
    if (digits) phones.add(digits);
  }

  return { emails, domains, phones };
}

/**
 * Accept suppressions in any convenient form:
 * - `KrwlStore` instance (has `.listSuppressions()`)
 * - Array of `{ kind, value }` suppression records
 * - Object `{ suppressedEmails, suppressedDomains, suppressedPhones }` or `{ emails, domains, phones }`
 *
 * @param {any} suppressions
 * @returns {SuppressionSets}
 */
function normalizeSuppressionsArg(suppressions) {
  if (!suppressions) return {};

  if (typeof suppressions.listSuppressions === 'function') {
    return normalizeSuppressionsArg(suppressions.listSuppressions());
  }

  if (Array.isArray(suppressions)) {
    const suppressedEmails = [];
    const suppressedDomains = [];
    const suppressedPhones = [];
    for (const item of suppressions) {
      if (!item || typeof item !== 'object') continue;
      const kind = String(item.kind || '').toLowerCase().trim();
      const val = String(item.value || '').trim();
      if (!val) continue;
      if (kind === 'email') suppressedEmails.push(val);
      else if (kind === 'domain') suppressedDomains.push(val);
      else if (kind === 'phone') suppressedPhones.push(val);
    }
    return { suppressedEmails, suppressedDomains, suppressedPhones };
  }

  if (typeof suppressions === 'object') {
    return {
      suppressedEmails: suppressions.suppressedEmails || suppressions.emails || [],
      suppressedDomains: suppressions.suppressedDomains || suppressions.domains || [],
      suppressedPhones: suppressions.suppressedPhones || suppressions.phones || [],
    };
  }

  return {};
}

/**
 * Test whether a URL or hostname matches any suppressed domain.
 * @param {string} hostOrUrl
 * @param {Set<string>} suppressedDomains
 * @returns {boolean}
 */
function isDomainSuppressed(hostOrUrl, suppressedDomains) {
  if (!hostOrUrl || suppressedDomains.size === 0) return false;
  const host = normalizeDomain(hostOrUrl);
  if (host && suppressedDomains.has(host)) return true;
  const reg = registrableHost(hostOrUrl);
  if (reg && suppressedDomains.has(reg)) return true;
  return false;
}

/**
 * Test whether an email is suppressed by exact address or by its domain.
 * @param {string} email
 * @param {{ emails: Set<string>, domains: Set<string> }} lookup
 * @returns {boolean}
 */
function isEmailSuppressed(email, lookup) {
  const lower = String(email || '').trim().toLowerCase();
  if (!lower) return true;
  if (lookup.emails.has(lower)) return true;
  const at = lower.lastIndexOf('@');
  if (at > 0) {
    const domain = lower.slice(at + 1);
    if (isDomainSuppressed(domain, lookup.domains)) return true;
  }
  return false;
}

/**
 * Test whether a phone is suppressed by raw string or normalized digits.
 * @param {string} phone
 * @param {Set<string>} suppressedPhones
 * @returns {boolean}
 */
function isPhoneSuppressed(phone, suppressedPhones) {
  if (!phone || suppressedPhones.size === 0) return false;
  const lower = String(phone).trim().toLowerCase();
  if (suppressedPhones.has(lower)) return true;
  const digits = normalizePhoneDigits(phone);
  if (digits && suppressedPhones.has(digits)) return true;
  return false;
}

/**
 * Extract an array of strings from a scalar, string array, or object array.
 * @param {any} value
 * @param {string} [propName]
 * @returns {string[]}
 */
function extractList(value, propName) {
  if (!value) return [];
  const items = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) out.push(s);
    } else if (item && typeof item === 'object') {
      const candidate = (propName && item[propName]) || item.value || item.url || '';
      const s = String(candidate).trim();
      if (s) out.push(s);
    }
  }
  return uniqStrings(out);
}

/**
 * Extract an Instagram handle from an Instagram profile URL.
 * @param {string | null | undefined} url
 * @returns {string}
 */
function extractInstagramHandleFromUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(String(url).trim());
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    if (host !== 'instagram.com' && host !== 'instagr.am') return '';
    const firstSeg = parsed.pathname.split('/').filter(Boolean)[0] || '';
    const clean = firstSeg.replace(/^@+/, '').trim();
    if (!clean || IG_RESERVED_SEGMENTS.has(clean.toLowerCase())) return '';
    return clean;
  } catch {
    return '';
  }
}

/**
 * Pick the first non-suppressed URL for a social network key.
 * @param {Record<string, any>} socials
 * @param {string[]} keys
 * @param {Set<string>} suppressedDomains
 * @returns {string}
 */
function pickSocialUrl(socials, keys, suppressedDomains) {
  for (const key of keys) {
    const urls = extractList(socials[key]);
    for (const url of urls) {
      if (!isDomainSuppressed(url, suppressedDomains)) {
        return url;
      }
    }
  }
  return '';
}

/**
 * Unpack enrichment object whether hydrated or JSON-serialized.
 * @param {Record<string, any>} place
 * @returns {Record<string, any>}
 */
function unpackEnrichment(place) {
  if (place.enrichment && typeof place.enrichment === 'object') {
    return place.enrichment;
  }
  if (typeof place.enrichment_json === 'string') {
    const parsed = safeJsonParse(place.enrichment_json, null);
    if (parsed && typeof parsed === 'object') return parsed;
  }
  return {};
}

/**
 * Flatten a place record into a clean, outreach-ready row with standardized
 * columns, `@handle` Instagram formatting, and suppression filtering.
 *
 * @param {Record<string, any>} place
 * @param {SuppressionSets} [suppressions]
 * @returns {FlatExportRow}
 */
export function flattenPlaceForExport(
  place,
  { suppressedEmails, suppressedDomains, suppressedPhones } = {},
) {
  const p = place && typeof place === 'object' ? place : {};
  const enr = unpackEnrichment(p);
  const socials = enr.socials && typeof enr.socials === 'object' ? enr.socials : {};
  const lookup = buildSuppressionLookup({ suppressedEmails, suppressedDomains, suppressedPhones });

  const rawWebsite = typeof p.website === 'string' ? p.website.trim() : '';
  const ownDomainSuppressed = Boolean(
    (p.host && isDomainSuppressed(p.host, lookup.domains)) ||
      (rawWebsite && isDomainSuppressed(rawWebsite, lookup.domains)),
  );

  const website = ownDomainSuppressed ? '' : rawWebsite;

  // Emails (filtered against suppressedEmails & suppressedDomains)
  const rawEmails = uniqStrings([
    ...extractList(enr.emails, 'email'),
    ...extractList(p.emails, 'email'),
  ]);
  const emails = ownDomainSuppressed
    ? []
    : rawEmails.filter((email) => !isEmailSuppressed(email, lookup));

  // Phones (filtered against suppressedPhones)
  const rawPhones = uniqStrings([
    ...extractList(enr.phones, 'phone'),
    ...extractList(p.phones, 'phone'),
  ]);
  const phones = ownDomainSuppressed
    ? []
    : rawPhones.filter((phone) => !isPhoneSuppressed(phone, lookup.phones));

  // Instagram handle & URL
  let igHandle = '';
  let igUrl = '';
  if (!ownDomainSuppressed && !isDomainSuppressed('instagram.com', lookup.domains)) {
    const rawHandle = String(enr.instagram_handle || p.instagram_handle || '')
      .trim()
      .replace(/^@+/, '')
      .replace(/\/+$/, '');
    const candidateIgUrls = uniqStrings([
      ...extractList(enr.instagram_url),
      ...extractList(p.instagram_url),
      ...extractList(socials.instagram),
    ]);
    igUrl = candidateIgUrls[0] || '';
    const resolvedHandle = rawHandle || extractInstagramHandleFromUrl(igUrl);
    if (resolvedHandle) {
      igHandle = `@${resolvedHandle}`;
      if (!igUrl) {
        igUrl = `https://www.instagram.com/${resolvedHandle}/`;
      }
    }
  }

  const facebook = ownDomainSuppressed
    ? ''
    : pickSocialUrl(socials, ['facebook', 'fb'], lookup.domains) ||
      (typeof p.facebook === 'string' && !isDomainSuppressed(p.facebook, lookup.domains)
        ? p.facebook.trim()
        : '');
  const tiktok = ownDomainSuppressed
    ? ''
    : pickSocialUrl(socials, ['tiktok'], lookup.domains) ||
      (typeof p.tiktok === 'string' && !isDomainSuppressed(p.tiktok, lookup.domains)
        ? p.tiktok.trim()
        : '');
  const linkedin = ownDomainSuppressed
    ? ''
    : pickSocialUrl(socials, ['linkedin'], lookup.domains) ||
      (typeof p.linkedin === 'string' && !isDomainSuppressed(p.linkedin, lookup.domains)
        ? p.linkedin.trim()
        : '');
  const xTwitter = ownDomainSuppressed
    ? ''
    : pickSocialUrl(socials, ['x_twitter', 'twitter', 'x'], lookup.domains) ||
      (typeof p.x_twitter === 'string' && !isDomainSuppressed(p.x_twitter, lookup.domains)
        ? p.x_twitter.trim()
        : '');
  const youtube = ownDomainSuppressed
    ? ''
    : pickSocialUrl(socials, ['youtube'], lookup.domains) ||
      (typeof p.youtube === 'string' && !isDomainSuppressed(p.youtube, lookup.domains)
        ? p.youtube.trim()
        : '');

  const qualityScore = Number.isFinite(Number(enr.quality_score))
    ? Math.max(0, Math.min(100, Math.round(Number(enr.quality_score))))
    : assessRecordQuality(p).score;

  const pagesCrawled = Number.isFinite(Number(enr.pages_crawled))
    ? Math.max(0, Math.floor(Number(enr.pages_crawled)))
    : Array.isArray(enr.pages_crawled)
      ? enr.pages_crawled.length
      : 0;

  const lat =
    p.lat !== null && p.lat !== undefined && p.lat !== '' && Number.isFinite(Number(p.lat))
      ? Number(p.lat)
      : '';
  const lon =
    p.lon !== null && p.lon !== undefined && p.lon !== '' && Number.isFinite(Number(p.lon))
      ? Number(p.lon)
      : '';

  return {
    id: String(p.id ?? ''),
    name: String(p.name ?? ''),
    category: String(p.category ?? ''),
    website,
    instagram_handle: igHandle,
    instagram_url: igUrl,
    primary_email: emails[0] || '',
    all_emails: emails.join('; '),
    primary_phone: phones[0] || '',
    all_phones: phones.join('; '),
    facebook,
    tiktok,
    linkedin,
    x_twitter: xTwitter,
    youtube,
    address: String(p.address ?? ''),
    city: String(p.city ?? ''),
    region: String(p.region ?? ''),
    postcode: String(p.postcode ?? ''),
    country: String(p.country ?? ''),
    lat,
    lon,
    source: String(p.source ?? ''),
    status: String(p.status ?? ''),
    quality_score: qualityScore,
    pages_crawled: pagesCrawled,
    enriched_at: String(p.enriched_at ?? ''),
  };
}

/**
 * Export places to CSV, JSONL, or JSON. Writes UTF-8 output to `outPath` (creating
 * parent directories automatically) when provided, or returns `{ count, outPath: null, content }`.
 *
 * @param {Iterable<Record<string, any>>} places
 * @param {{
 *   format?: 'csv' | 'jsonl' | 'json',
 *   outPath?: string | null,
 *   suppressions?: any,
 *   bom?: boolean,
 *   neutralizeFormulas?: boolean,
 * }} [options]
 * @returns {{ count: number, outPath: string | null, content?: string }}
 */
export function exportPlaces(
  places,
  { format = 'csv', outPath = null, suppressions = null, bom = false, neutralizeFormulas = false } = {},
) {
  const fmt = String(format || 'csv').toLowerCase().trim();
  if (fmt !== 'csv' && fmt !== 'jsonl' && fmt !== 'json') {
    throw new Error(`Unsupported export format: ${format} (expected csv, jsonl, or json)`);
  }

  const suppressionSets = normalizeSuppressionsArg(suppressions);
  const rows = Array.from(places || []).map((place) =>
    flattenPlaceForExport(place, suppressionSets),
  );

  let content = '';
  if (fmt === 'csv') {
    const header = EXPORT_COLUMNS.join(',');
    const body = rows.map((row) =>
      EXPORT_COLUMNS.map((col) => csvEscape(row[col], { neutralizeFormulas })).join(','),
    );
    const csvText = [header, ...body].join('\n') + '\n';
    content = bom ? `\uFEFF${csvText}` : csvText;
  } else if (fmt === 'jsonl') {
    content = rows.length > 0 ? rows.map((row) => JSON.stringify(row)).join('\n') + '\n' : '';
  } else {
    content = `${JSON.stringify(rows, null, 2)}\n`;
  }

  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, content, 'utf8');
    return { count: rows.length, outPath };
  }

  return { count: rows.length, outPath: null, content };
}
