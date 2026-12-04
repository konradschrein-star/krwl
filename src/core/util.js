import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_USER_AGENT =
  process.env.KRWL_USER_AGENT ||
  'krwl/0.1 (+https://github.com/konradschrein-star/krwl)';

const TWO_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'ltd.uk', 'plc.uk', 'me.uk', 'ac.uk', 'gov.uk', 'nhs.uk',
  'com.au', 'net.au', 'org.au', 'co.nz', 'org.nz', 'co.za', 'co.jp', 'ne.jp',
  'or.jp', 'com.br', 'com.mx', 'co.in', 'co.il', 'com.sg', 'com.hk', 'co.je',
]);

/**
 * Load simple KEY=VALUE lines from an optional .env file into a plain object.
 * Never mutates process.env; environment variables always take precedence.
 * @param {string} [cwd=process.cwd()]
 * @returns {Record<string, string>}
 */
export function loadDotEnv(cwd = process.cwd()) {
  const out = {};
  const file = path.join(cwd, '.env');
  if (!fs.existsSync(file)) return out;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
  } catch {
    return out;
  }
  return out;
}

/**
 * Read a configuration value from process.env first, then an optional .env file.
 * @param {string} key
 * @param {string} [fallback='']
 * @param {string} [cwd=process.cwd()]
 * @returns {string}
 */
export function getEnv(key, fallback = '', cwd = process.cwd()) {
  if (process.env[key] !== undefined && process.env[key] !== '') {
    return process.env[key];
  }
  const fileEnv = loadDotEnv(cwd);
  if (fileEnv[key] !== undefined && fileEnv[key] !== '') {
    return fileEnv[key];
  }
  return fallback;
}

/**
 * Normalize a URL string to an absolute http/https URL, or null if invalid.
 * @param {string | null | undefined} raw
 * @param {string} [base]
 * @returns {string | null}
 */
export function normalizeUrl(raw, base) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (/^(mailto:|tel:|javascript:|data:|#)/i.test(s)) return null;
  if (!base && !/^https?:\/\//i.test(s)) {
    if (s.startsWith('//')) s = `https:${s}`;
    else if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$|\?|#)/i.test(s)) s = `https://${s}`;
    else return null;
  }
  try {
    const u = base ? new URL(s, base) : new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Extract the lowercased hostname without leading `www.`.
 * @param {string | null | undefined} raw
 * @returns {string}
 */
export function hostOf(raw) {
  const norm = normalizeUrl(raw);
  if (!norm) return '';
  try {
    return new URL(norm).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Extract the registrable domain (eTLD+1 heuristic) from a URL or hostname.
 * @param {string | null | undefined} raw
 * @returns {string}
 */
export function registrableHost(raw) {
  const h = hostOf(raw);
  if (!h) return '';
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  const tail2 = parts.slice(-2).join('.');
  if (TWO_PART_TLDS.has(tail2) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return tail2;
}

/**
 * Stable, human-readable URL slug with consecutive duplicate tokens collapsed.
 * @param {string} input
 * @returns {string}
 */
export function slugify(input) {
  const base = String(input || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/&/g, ' and ')
    .replace(/['’`.]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const tokens = base.split('-').filter(Boolean);
  const collapsed = [];
  for (const tok of tokens) {
    if (collapsed[collapsed.length - 1] !== tok) collapsed.push(tok);
  }
  return collapsed.join('-');
}

/**
 * Case-insensitive deduplication preserving first-seen casing and order.
 * @param {Iterable<string | null | undefined> | null | undefined} values
 * @returns {string[]}
 */
export function uniqStrings(values) {
  const seen = new Set();
  const out = [];
  for (const v of values || []) {
    const s = String(v ?? '').trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/**
 * ISO-8601 UTC timestamp.
 * @returns {string}
 */
export function nowIso() {
  return new Date().toISOString();
}

/**
 * Promise-based delay.
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bounded-concurrency async map preserving input order.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapPool(items, concurrency, worker) {
  const list = Array.from(items || []);
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length || 1));
  const results = new Array(list.length);
  let cursor = 0;

  async function next() {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await worker(list[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => next()));
  return results;
}

/**
 * Safely parse JSON, returning fallback on failure.
 * @template T
 * @param {string | null | undefined} text
 * @param {T} [fallback=null]
 * @returns {T}
 */
export function safeJsonParse(text, fallback = null) {
  if (typeof text !== 'string' || !text.trim()) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * Great-circle distance in kilometers between two lat/lon pairs (Haversine).
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number}
 */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
