import { DEFAULT_USER_AGENT, normalizeUrl } from './util.js';

/** Maximum robots.txt payload read per RFC 9309 (512 KiB). */
const MAX_ROBOTS_BYTES = 512 * 1024;

/**
 * Case-sensitive deduplication preserving first-seen order (URL paths are case-sensitive per RFC 9309).
 * @param {string[]} values
 * @returns {string[]}
 */
function uniqExact(values) {
  const seen = new Set();
  const out = [];
  for (const v of values) {
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

/**
 * @typedef {object} RobotsRules
 * @property {string[]} disallow - Disallow path patterns for the matched agent.
 * @property {string[]} allow - Allow path patterns for the matched agent.
 * @property {number | null} crawlDelayMs - Parsed Crawl-delay in milliseconds, or null.
 * @property {string[]} sitemaps - Sitemap URLs declared anywhere in robots.txt.
 */

/**
 * @typedef {object} RobotsCheckResult
 * @property {boolean} allowed - Whether the URL path is allowed for the configured user agent.
 * @property {number | null} crawlDelayMs - Crawl-delay in milliseconds, or null.
 * @property {string[]} sitemaps - Sitemap URLs declared in the origin's robots.txt.
 */

/**
 * @typedef {object} RobotsCacheOptions
 * @property {string} [userAgent] - User-Agent header and product token to match.
 * @property {number} [timeoutMs] - Fetch timeout in milliseconds (default 8000).
 * @property {typeof fetch} [fetchImpl] - Fetch implementation (defaults to global fetch).
 * @property {{ get: (ns: string, key: string) => any, set: (ns: string, key: string, val: any) => void } | null} [cache] - Optional DiskCache.
 */

/**
 * Create an empty (fully permissive) robots rule set.
 * @returns {RobotsRules}
 */
function emptyRules() {
  return { disallow: [], allow: [], crawlDelayMs: null, sitemaps: [] };
}

/**
 * Extract the primary product token from a User-Agent string (lowercased).
 * Example: `'krwl/0.1 (+https://...)'` -> `'krwl'`.
 * @param {string} userAgent
 * @returns {string}
 */
function extractProductToken(userAgent) {
  const s = String(userAgent || 'krwl').trim().toLowerCase();
  if (!s) return 'krwl';
  return s.split(/[\s/]+/)[0] || 'krwl';
}

/**
 * Score how specifically a `User-agent:` directive value matches our user agent.
 * Returns `-1` for no match, `0` for wildcard `*`, or a positive specificity score.
 * @param {string} ruleAgent
 * @param {string} userAgent
 * @returns {number}
 */
function agentMatchScore(ruleAgent, userAgent) {
  const val = String(ruleAgent || '').trim().toLowerCase();
  if (!val) return -1;
  if (val === '*') return 0;

  const ruleToken = val.split('/')[0].trim();
  if (!ruleToken) return -1;

  const uaLower = String(userAgent || 'krwl').trim().toLowerCase();
  const uaPrimary = extractProductToken(uaLower);
  const uaTokens = uaLower.split(/[\s/;()]+/).filter(Boolean);

  if (uaPrimary === ruleToken) return 1000 + ruleToken.length;
  if (uaTokens.includes(ruleToken)) return 500 + ruleToken.length;
  if (uaPrimary.startsWith(`${ruleToken}-`) || uaPrimary.startsWith(`${ruleToken}_`)) {
    return ruleToken.length;
  }
  return -1;
}

/**
 * Convert a robots.txt path pattern (supporting `*` wildcards and trailing `$` anchor)
 * into a RegExp that tests a URL path+query.
 * @param {string} pattern
 * @returns {RegExp}
 */
function compileRobotsPattern(pattern) {
  const hasEndAnchor = pattern.endsWith('$');
  const body = hasEndAnchor ? pattern.slice(0, -1) : pattern;
  const escaped = body
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}${hasEndAnchor ? '$' : ''}`);
}

/**
 * Parse a `robots.txt` document for a given user agent per RFC 9309.
 *
 * - Specific matching `User-agent` groups take precedence over `User-agent: *`.
 * - Consecutive `User-agent` lines share the following directives.
 * - `Sitemap:` lines are collected globally regardless of agent group.
 * - `Crawl-delay:` is converted from seconds to milliseconds.
 *
 * @param {string} text
 * @param {string} [userAgent='krwl']
 * @returns {RobotsRules}
 */
export function parseRobotsTxt(text, userAgent = 'krwl') {
  if (!text || typeof text !== 'string') return emptyRules();

  const cleaned = text.replace(/^\uFEFF/, '');
  // Guard against HTML soft-404 pages served with 200 OK at /robots.txt.
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(cleaned)) {
    return emptyRules();
  }

  /** @type {Array<{ agents: string[], disallow: string[], allow: string[], crawlDelayMs: number | null }>} */
  const groups = [];
  /** @type {string[]} */
  const sitemaps = [];

  /** @type {{ agents: string[], disallow: string[], allow: string[], crawlDelayMs: number | null } | null} */
  let currentGroup = null;
  let seenDirectiveInGroup = false;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const noComment = rawLine.replace(/#.*$/, '').trim();
    if (!noComment) continue;

    const colon = noComment.indexOf(':');
    if (colon <= 0) continue;

    const key = noComment.slice(0, colon).trim().toLowerCase();
    const value = noComment.slice(colon + 1).trim();

    if (key === 'sitemap') {
      const normalized = normalizeUrl(value);
      if (normalized) sitemaps.push(normalized);
      continue;
    }

    if (key === 'user-agent') {
      if (!currentGroup || seenDirectiveInGroup) {
        currentGroup = { agents: [], disallow: [], allow: [], crawlDelayMs: null };
        groups.push(currentGroup);
        seenDirectiveInGroup = false;
      }
      if (value) currentGroup.agents.push(value);
      continue;
    }

    if (!currentGroup) continue;
    seenDirectiveInGroup = true;

    if (key === 'disallow') {
      // Empty Disallow means allow everything (do not add an empty pattern).
      if (value) currentGroup.disallow.push(value);
    } else if (key === 'allow') {
      if (value) currentGroup.allow.push(value);
    } else if (key === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) {
        const ms = Math.round(seconds * 1000);
        currentGroup.crawlDelayMs =
          currentGroup.crawlDelayMs === null ? ms : Math.max(currentGroup.crawlDelayMs, ms);
      }
    }
  }

  let bestScore = -1;
  /** @type {Array<{ score: number, group: typeof groups[number] }>} */
  const matched = [];

  for (const group of groups) {
    let groupBest = -1;
    for (const agent of group.agents) {
      const score = agentMatchScore(agent, userAgent);
      if (score > groupBest) groupBest = score;
    }
    if (groupBest >= 0) {
      matched.push({ score: groupBest, group });
      if (groupBest > bestScore) bestScore = groupBest;
    }
  }

  const disallow = [];
  const allow = [];
  /** @type {number | null} */
  let crawlDelayMs = null;

  for (const entry of matched) {
    if (entry.score !== bestScore) continue;
    disallow.push(...entry.group.disallow);
    allow.push(...entry.group.allow);
    if (entry.group.crawlDelayMs !== null) {
      crawlDelayMs =
        crawlDelayMs === null
          ? entry.group.crawlDelayMs
          : Math.max(crawlDelayMs, entry.group.crawlDelayMs);
    }
  }

  return {
    disallow: uniqExact(disallow),
    allow: uniqExact(allow),
    crawlDelayMs,
    sitemaps: uniqExact(sitemaps),
  };
}

/**
 * Evaluate whether a URL pathname (and optional query string) is allowed by parsed rules.
 * Uses RFC 9309 longest-match precedence; on equal length, `Allow` overrides `Disallow`.
 *
 * @param {string} pathname
 * @param {Pick<RobotsRules, 'disallow' | 'allow'> | null | undefined} rules
 * @returns {boolean}
 */
export function isPathAllowed(pathname, rules) {
  if (!rules || !Array.isArray(rules.disallow) || rules.disallow.length === 0) {
    return true;
  }

  let target = String(pathname || '/');
  if (/^https?:\/\//i.test(target)) {
    try {
      const u = new URL(target);
      target = `${u.pathname || '/'}${u.search || ''}`;
    } catch {
      return false;
    }
  } else if (!target.startsWith('/')) {
    target = `/${target}`;
  }

  let bestDisallowLen = -1;
  for (const pattern of rules.disallow) {
    if (!pattern) continue;
    const normalizedPattern = pattern.startsWith('/') ? pattern : `/${pattern}`;
    try {
      if (compileRobotsPattern(normalizedPattern).test(target)) {
        if (normalizedPattern.length > bestDisallowLen) {
          bestDisallowLen = normalizedPattern.length;
        }
      }
    } catch {
      // Ignore malformed pattern rather than failing open/closed unpredictably.
    }
  }

  if (bestDisallowLen < 0) return true;

  let bestAllowLen = -1;
  for (const pattern of rules.allow || []) {
    if (!pattern) continue;
    const normalizedPattern = pattern.startsWith('/') ? pattern : `/${pattern}`;
    try {
      if (compileRobotsPattern(normalizedPattern).test(target)) {
        if (normalizedPattern.length > bestAllowLen) {
          bestAllowLen = normalizedPattern.length;
        }
      }
    } catch {
      // Ignore malformed pattern.
    }
  }

  return bestAllowLen >= bestDisallowLen;
}

/**
 * Read a response body up to a byte cap, cancelling any excess stream data.
 * @param {Response} res
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readLimitedText(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (total + value.byteLength >= maxBytes) {
          const slice = value.subarray(0, Math.max(0, maxBytes - total));
          if (slice.byteLength > 0) {
            chunks.push(slice);
            total += slice.byteLength;
          }
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } catch {
      await reader.cancel().catch(() => {});
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(merged);
  }
  const text = await res.text();
  return text.length > maxBytes ? text.slice(0, maxBytes) : text;
}

/**
 * Per-origin `robots.txt` fetcher and cache (in-memory + optional DiskCache).
 *
 * Follows RFC 9309:
 * - Caches parsed rules per origin and deduplicates concurrent in-flight fetches.
 * - Fails open cleanly on 4xx (including 404/401/403) and network errors.
 */
export class RobotsCache {
  /**
   * @param {RobotsCacheOptions} [options]
   */
  constructor({
    userAgent = DEFAULT_USER_AGENT,
    timeoutMs = 8000,
    fetchImpl = globalThis.fetch,
    cache = null,
  } = {}) {
    this.userAgent = userAgent;
    this.agentToken = extractProductToken(userAgent);
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000;
    this.fetchImpl = fetchImpl;
    this.cache = cache;
    /** @type {Map<string, RobotsRules>} */
    this._memory = new Map();
    /** @type {Map<string, Promise<RobotsRules>>} */
    this._inFlight = new Map();
  }

  /**
   * Fetch (or retrieve cached) parsed `robots.txt` rules for a given origin.
   * @param {string} origin
   * @returns {Promise<RobotsRules>}
   */
  async getRules(origin) {
    const cachedMem = this._memory.get(origin);
    if (cachedMem) return cachedMem;

    const diskKey = `${origin}::${this.agentToken}`;
    if (this.cache) {
      const cachedDisk = this.cache.get('robots', diskKey);
      if (cachedDisk && Array.isArray(cachedDisk.disallow) && Array.isArray(cachedDisk.allow)) {
        /** @type {RobotsRules} */
        const rules = {
          disallow: cachedDisk.disallow,
          allow: cachedDisk.allow,
          crawlDelayMs: Number.isFinite(cachedDisk.crawlDelayMs) ? cachedDisk.crawlDelayMs : null,
          sitemaps: Array.isArray(cachedDisk.sitemaps) ? cachedDisk.sitemaps : [],
        };
        this._memory.set(origin, rules);
        return rules;
      }
    }

    const pending = this._inFlight.get(origin);
    if (pending) return pending;

    const promise = this._fetchRules(origin, diskKey);
    this._inFlight.set(origin, promise);
    try {
      return await promise;
    } finally {
      this._inFlight.delete(origin);
    }
  }

  /**
   * @param {string} origin
   * @param {string} diskKey
   * @returns {Promise<RobotsRules>}
   */
  async _fetchRules(origin, diskKey) {
    let rules = emptyRules();
    let cacheOnDisk = false;

    try {
      const res = await this.fetchImpl(`${origin}/robots.txt`, {
        headers: {
          'User-Agent': this.userAgent,
          Accept: 'text/plain, text/*;q=0.9, */*;q=0.1',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status >= 200 && res.status < 300) {
        const text = await readLimitedText(res, MAX_ROBOTS_BYTES);
        rules = parseRobotsTxt(text, this.userAgent);
        cacheOnDisk = true;
      } else if (res.status >= 400 && res.status < 500) {
        // Per RFC 9309 §2.3.1.3, 4xx unavailable statuses fail open cleanly.
        await res.body?.cancel?.().catch(() => {});
        rules = emptyRules();
        cacheOnDisk = res.status === 404 || res.status === 410;
      } else {
        // 5xx or unexpected status: fail open for the request, do not persist on disk.
        await res.body?.cancel?.().catch(() => {});
        rules = emptyRules();
      }
    } catch {
      // Network error or timeout: fail open cleanly without crashing.
      rules = emptyRules();
    }

    this._memory.set(origin, rules);
    if (cacheOnDisk && this.cache) {
      this.cache.set('robots', diskKey, rules);
    }
    return rules;
  }

  /**
   * Check whether a URL is allowed by its origin's `robots.txt`.
   * @param {string} url
   * @returns {Promise<RobotsCheckResult>}
   */
  async check(url) {
    const normalized = normalizeUrl(url);
    if (!normalized) {
      return { allowed: false, crawlDelayMs: null, sitemaps: [] };
    }

    let parsed;
    try {
      parsed = new URL(normalized);
    } catch {
      return { allowed: false, crawlDelayMs: null, sitemaps: [] };
    }

    const rules = await this.getRules(parsed.origin);
    const allowed = isPathAllowed(`${parsed.pathname || '/'}${parsed.search || ''}`, rules);

    return {
      allowed,
      crawlDelayMs: rules.crawlDelayMs,
      sitemaps: [...rules.sitemaps],
    };
  }

  /**
   * Clear the in-memory robots rule cache.
   */
  clear() {
    this._memory.clear();
  }
}
