import {
  DEFAULT_USER_AGENT,
  normalizeUrl,
  nowIso,
  safeJsonParse,
  sleep,
} from './util.js';
import { RobotsCache } from './robots.js';

/** Cap robots.txt Crawl-delay to avoid stalling crawls on hostile values. */
const MAX_CRAWL_DELAY_MS = 10_000;

/**
 * @typedef {'cache' | 'http' | 'browser' | 'firecrawl' | 'robots' | 'error'} FetchTier
 */

/**
 * @typedef {object} BlockCheckResult
 * @property {boolean} blocked
 * @property {string | null} reason
 */

/**
 * @typedef {object} FetchResult
 * @property {string} url
 * @property {string} finalUrl
 * @property {number} status
 * @property {boolean} ok
 * @property {string} html
 * @property {string} contentType
 * @property {FetchTier} tier
 * @property {boolean} blocked
 * @property {string | null} blockReason
 * @property {string} fetchedAt
 * @property {string | null} error
 */

/**
 * @typedef {object} FetcherOptions
 * @property {string} [userAgent]
 * @property {number} [hostDelayMs=1500]
 * @property {number} [timeoutMs=20000]
 * @property {number} [maxBytes=5000000]
 * @property {boolean} [respectRobots=true]
 * @property {boolean} [allowBrowser=false]
 * @property {boolean} [allowFirecrawl=false]
 * @property {string} [firecrawlApiKey='']
 * @property {string[]} [proxies=[]]
 * @property {{ get: (ns: string, key: string) => any, set: (ns: string, key: string, val: any) => void } | null} [cache=null]
 * @property {typeof fetch} [fetchImpl]
 * @property {(msg: string) => void} [log]
 */

/**
 * @typedef {object} FetchCallOptions
 * @property {boolean} [fresh=false]
 * @property {boolean} [respectRobots]
 * @property {boolean} [allowBrowser]
 * @property {boolean} [allowFirecrawl]
 * @property {number} [timeoutMs]
 * @property {number} [maxBytes]
 */

/**
 * Case-insensitive header lookup supporting native Headers, Maps, and plain objects.
 * @param {Headers | Map<string, string> | Record<string, string> | null | undefined} headers
 * @param {string} name
 * @returns {string}
 */
function getHeader(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const val = headers.get(name) ?? headers.get(target);
    return val ? String(val) : '';
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && v != null) return String(v);
    }
  }
  return '';
}

/**
 * Strip scripts, styles, noscript, svg, comments, and tags to estimate visible body text.
 * @param {string} html
 * @returns {string}
 */
function extractVisibleText(html) {
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const scope = bodyMatch ? bodyMatch[1] : html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '');
  return scope
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract lowercased text inside `<title>...</title>`.
 * @param {string} html
 * @returns {string}
 */
function extractTitle(html) {
  const m = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

/**
 * Detect whether an HTML document is an empty client-side JavaScript shell
 * (React, Next.js, Vue, Nuxt, Angular, Svelte, or loading stub) that requires
 * browser rendering — without false-positiving small static HTML pages.
 *
 * @param {string | null | undefined} html
 * @returns {boolean}
 */
export function looksLikeJsShell(html) {
  if (!html || typeof html !== 'string') return false;
  const trimmed = html.trim();
  if (!trimmed) return false;

  // Non-HTML payloads (e.g., XML sitemaps, JSON, plain text) are not JS shells.
  if (!/<(?:!doctype\s+html|html|head|body|div|script|app-root)\b/i.test(trimmed)) {
    return false;
  }

  const visibleText = extractVisibleText(trimmed);
  const visibleLen = visibleText.length;

  // If substantial visible text is already present, server-side HTML is usable.
  if (visibleLen >= 350) return false;

  const hasScript = /<script\b/i.test(trimmed);

  // Explicit <noscript> warning asking the visitor to enable JavaScript.
  const noscriptMatches = trimmed.match(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi) || [];
  const hasJsRequiredNoscript = noscriptMatches.some((block) =>
    /(?:enable|activate|turn on|requires?|must have|need to enable)\s+(?:your\s+)?(?:javascript|js)\b|javascript\s+(?:is\s+)?(?:required|disabled|must be enabled)/i.test(
      block,
    ),
  );
  if (hasJsRequiredNoscript && visibleLen < 200) return true;

  // Empty SPA mount container (React, Vue, Next, Nuxt, Svelte, Gatsby, Angular).
  const hasEmptySpaMount =
    /<div\b[^>]*\bid=["'](?:root|app|__next|__nuxt|svelte|gatsby-focus-wrapper|root-app|mount)["'][^>]*>\s*(?:<!--[\s\S]*?-->\s*)*<\/div>/i.test(
      trimmed,
    ) || /<app-root\b[^>]*>\s*(?:<!--[\s\S]*?-->\s*)*<\/app-root>/i.test(trimmed);

  if (hasEmptySpaMount && hasScript && visibleLen < 200) return true;

  // Framework loader markers with very sparse rendered text.
  const hasFrameworkMarker =
    /__NEXT_DATA__|__NUXT__|window\.__NUXT__|_next\/static\/|data-reactroot|data-v-app|ng-app\b|ng-version=|webpackJsonp|\/@vite\/client/i.test(
      trimmed,
    );
  if (hasFrameworkMarker && hasScript && visibleLen < 120) return true;

  // Minimal loading placeholder with scripts and no real body content.
  if (
    hasScript &&
    visibleLen < 80 &&
    (visibleLen === 0 ||
      /^(?:loading|please wait|initializing|booting|redirecting)[.\s…!]*$/i.test(visibleText))
  ) {
    return true;
  }

  // Heavy script bundle stub with almost zero visible text.
  const scriptCount = (trimmed.match(/<script\b/gi) || []).length;
  if (scriptCount >= 3 && trimmed.length > 2000 && visibleLen < 60) {
    return true;
  }

  return false;
}

/**
 * Detect HTTP-level blocks, anti-bot interstitials, and CAPTCHA walls
 * (Cloudflare, Turnstile, hCaptcha, reCAPTCHA, DataDome, PerimeterX, Akamai, WAFs).
 *
 * Distinguishes actual challenge walls from normal pages that happen to embed
 * a CAPTCHA widget inside a contact form.
 *
 * @param {number} status
 * @param {string | null | undefined} html
 * @param {Headers | Map<string, string> | Record<string, string> | null | undefined} [headers]
 * @returns {BlockCheckResult}
 */
export function looksBlocked(status, html, headers = null) {
  const code = Number(status) || 0;
  const body = typeof html === 'string' ? html : '';
  const title = body ? extractTitle(body) : '';
  const visibleText = body ? extractVisibleText(body) : '';
  const visibleLen = visibleText.length;
  const titleAndVisible = `${title} ${visibleText}`;

  const cfMitigated = getHeader(headers, 'cf-mitigated').toLowerCase();
  const server = getHeader(headers, 'server').toLowerCase();
  const xDatadome = getHeader(headers, 'x-datadome');
  const awsWafAction = getHeader(headers, 'x-amzn-waf-action').toLowerCase();

  const isBlockStatus = code === 403 || code === 429 || code === 503;
  const hasChallengeWording =
    /(?:just a moment|attention required|verify you are human|are you a robot|not a robot|unusual traffic|automated queries|security check|checking your browser|checking if the site connection is secure|enable javascript and cookies to continue|access denied|you have been blocked|bot protection|human verification|please complete the captcha|press\s*&\s*hold)/i.test(
      titleAndVisible,
    );
  const hasContactForm =
    /<(?:textarea|input\b[^>]*type=["']email["'])/i.test(body) &&
    !/captcha|challenge|blocked|access denied/i.test(title);

  // 1. Cloudflare challenges & Attention Required interstitials.
  if (cfMitigated.includes('challenge')) {
    return { blocked: true, reason: 'cloudflare-challenge' };
  }
  if (
    /attention required!?\s*\|\s*cloudflare/i.test(title) ||
    /sorry, you have been blocked[\s\S]{0,400}cloudflare/i.test(body)
  ) {
    return { blocked: true, reason: 'cloudflare-attention-required' };
  }
  if (
    /^(?:just a moment|one more step)[.\s…]*$/i.test(title) ||
    /\/cdn-cgi\/challenge-platform|_cf_chl_opt|window\._cf_chl_ctx|cf-browser-verification/i.test(
      body,
    ) ||
    (/checking if the site connection is secure|enable javascript and cookies to continue/i.test(
      body,
    ) &&
      /cloudflare|ray id/i.test(body))
  ) {
    return { blocked: true, reason: 'cloudflare-challenge' };
  }

  // 2. Cloudflare Turnstile challenge gates.
  if (/challenges\.cloudflare\.com\/turnstile|\bcf-turnstile\b/i.test(body)) {
    if (isBlockStatus || hasChallengeWording || (visibleLen < 160 && !hasContactForm)) {
      return { blocked: true, reason: 'cloudflare-turnstile' };
    }
  }

  // 3. DataDome interstitials.
  if (
    (xDatadome && isBlockStatus) ||
    /geo\.captcha-delivery\.com|captcha-delivery\.com\/captcha|datadome\.co\/captcha|dd\s*=\s*\{[^}]*['"]cid['"]/i.test(
      body,
    )
  ) {
    return { blocked: true, reason: 'datadome-challenge' };
  }

  // 4. PerimeterX / HUMAN Security interstitials.
  if (
    /\bpx-captcha\b|captcha\.px-cdn\.net|_pxAppId|perimeterx\.net/i.test(body) &&
    (isBlockStatus || hasChallengeWording || visibleLen < 1200)
  ) {
    return { blocked: true, reason: 'perimeterx-challenge' };
  }

  // 5. Akamai Bot Manager / EdgeSuite Access Denied.
  if (
    (code === 403 && server.includes('akamaighost')) ||
    (visibleLen < 1200 &&
      /access denied/i.test(titleAndVisible) &&
      /reference\s*#\d+\.[a-f0-9]+|errors\.edgesuite\.net|akamai/i.test(body))
  ) {
    return { blocked: true, reason: 'akamai-access-denied' };
  }

  // 6. Imperva/Incapsula, Sucuri, AWS WAF.
  if (/_Incapsula_Resource|Incapsula incident ID/i.test(body)) {
    return { blocked: true, reason: 'imperva-incapsula' };
  }
  if (/Sucuri WebSite Firewall[\s\S]{0,200}Access Denied/i.test(body)) {
    return { blocked: true, reason: 'sucuri-waf' };
  }
  if (
    awsWafAction === 'challenge' ||
    awsWafAction === 'captcha' ||
    /aws-waf-captcha|awswaf\.com/i.test(body)
  ) {
    return { blocked: true, reason: 'aws-waf-challenge' };
  }

  // 7. hCaptcha challenge walls (avoiding false positives on normal contact forms).
  if (/hcaptcha\.com\/1\/api\.js|class=["'][^"']*\bh-captcha\b/i.test(body)) {
    if (isBlockStatus || hasChallengeWording || (visibleLen < 160 && !hasContactForm)) {
      return { blocked: true, reason: 'hcaptcha-challenge' };
    }
  }

  // 8. reCAPTCHA challenge walls (avoiding false positives on normal contact forms).
  if (/google\.com\/recaptcha|gstatic\.com\/recaptcha|class=["'][^"']*\bg-recaptcha\b/i.test(body)) {
    if (isBlockStatus || hasChallengeWording || (visibleLen < 160 && !hasContactForm)) {
      return { blocked: true, reason: 'recaptcha-challenge' };
    }
  }

  // 9. Generic soft-block / access denied interstitial on 2xx.
  if (
    visibleLen > 0 &&
    visibleLen < 500 &&
    (/(?:\baccess denied\b|attention required|verify you are human|you have been blocked|sorry,\s*you have been blocked|bot protection|please complete the security check)/i.test(
      title,
    ) ||
      (visibleLen < 300 &&
        /^(?:access denied|attention required|verify you are human|you have been blocked)\b/i.test(
          visibleText,
        )))
  ) {
    return { blocked: true, reason: 'access-denied' };
  }

  // 10. HTTP status fallbacks.
  if (code === 429) return { blocked: true, reason: 'http-429-rate-limited' };
  if (code === 403) return { blocked: true, reason: 'http-403-forbidden' };
  if (code === 503) return { blocked: true, reason: 'http-503-service-unavailable' };

  return { blocked: false, reason: null };
}

/**
 * Check whether an HTTP Content-Type header represents an HTML/XML/text document
 * we should download rather than a binary asset (PDF, image, video, archive, etc.).
 * @param {string} contentType
 * @returns {boolean}
 */
function isTextualContentType(contentType) {
  if (!contentType) return true;
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!mime) return true;
  if (
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('font/')
  ) {
    return false;
  }
  if (
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/xml' ||
    mime === 'text/xml' ||
    mime === 'text/plain' ||
    mime.endsWith('+xml')
  ) {
    return true;
  }
  return false;
}

/**
 * Inspect leading bytes for common binary file magic headers or NUL bytes.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function looksLikeBinaryPayload(bytes) {
  const sampleLen = Math.min(bytes.byteLength, 512);
  if (sampleLen === 0) return false;
  // %PDF-
  if (
    sampleLen >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return true;
  }
  // PNG (\x89PNG), JPEG (\xFF\xD8\xFF), ZIP/DOCX (PK\x03\x04), GZIP (\x1F\x8B)
  if (
    (sampleLen >= 4 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47) ||
    (sampleLen >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    (sampleLen >= 4 &&
      bytes[0] === 0x50 &&
      bytes[1] === 0x4b &&
      bytes[2] === 0x03 &&
      bytes[3] === 0x04) ||
    (sampleLen >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)
  ) {
    return true;
  }
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0x00) return true;
  }
  return false;
}

/**
 * Extract charset from Content-Type header or HTML `<meta>` declarations,
 * then decode raw bytes with TextDecoder (defaulting to UTF-8).
 * @param {Uint8Array} bytes
 * @param {string} contentType
 * @returns {string}
 */
function decodeResponseBytes(bytes, contentType) {
  let charset = '';
  const headerMatch = String(contentType || '').match(/charset\s*=\s*"?([^";\s]+)"?/i);
  if (headerMatch) {
    charset = headerMatch[1].trim().toLowerCase();
  } else {
    const preview = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    const metaDirect = preview.match(/<meta\b[^>]*\bcharset\s*=\s*["']?([^"'\s;/>]+)/i);
    const metaHttpEquiv = preview.match(
      /<meta\b[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([^"'\s;]+)/i,
    );
    charset = (metaDirect?.[1] || metaHttpEquiv?.[1] || '').trim().toLowerCase();
  }

  if (charset) {
    try {
      return new TextDecoder(charset, { fatal: false }).decode(bytes);
    } catch {
      // Unsupported charset label; fall back to UTF-8 below.
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/**
 * Read a fetch Response body up to `maxBytes`, cancelling any remaining stream bytes.
 * @param {Response} res
 * @param {number} maxBytes
 * @param {string} contentType
 * @returns {Promise<{ text: string, binary: boolean, bytesRead: number }>}
 */
async function readResponseTextCapped(res, maxBytes, contentType) {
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

        if (total === 0 && !contentType && looksLikeBinaryPayload(value)) {
          await reader.cancel().catch(() => {});
          return { text: '', binary: true, bytesRead: 0 };
        }

        if (total + value.byteLength >= maxBytes) {
          const remaining = Math.max(0, maxBytes - total);
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            total += remaining;
          }
          await reader.cancel().catch(() => {});
          break;
        }

        chunks.push(value);
        total += value.byteLength;
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    if (!contentType && looksLikeBinaryPayload(merged)) {
      return { text: '', binary: true, bytesRead: total };
    }
    return { text: decodeResponseBytes(merged, contentType), binary: false, bytesRead: total };
  }

  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    const raw = new Uint8Array(ab);
    const bytes = raw.byteLength > maxBytes ? raw.subarray(0, maxBytes) : raw;
    if (!contentType && looksLikeBinaryPayload(bytes)) {
      return { text: '', binary: true, bytesRead: bytes.byteLength };
    }
    return { text: decodeResponseBytes(bytes, contentType), binary: false, bytesRead: bytes.byteLength };
  }

  if (typeof res.text === 'function') {
    const text = await res.text();
    const clipped = text.length > maxBytes ? text.slice(0, maxBytes) : text;
    return { text: clipped, binary: false, bytesRead: clipped.length };
  }

  return { text: '', binary: false, bytesRead: 0 };
}

/**
 * Parse a proxy URL into Playwright's `{ server, username, password }` structure.
 * @param {string | null | undefined} raw
 * @returns {{ server: string, username?: string, password?: string } | null}
 */
function parseProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.includes('://') ? raw.trim() : `http://${raw.trim()}`);
    return {
      server: `${u.protocol}//${u.host}`,
      ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
      ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Polite, tiered HTTP/Browser/Firecrawl fetcher with DiskCache, RFC 9309 robots.txt
 * enforcement, per-host rate limiting, binary rejection, and anti-bot detection.
 */
export class Fetcher {
  /**
   * @param {FetcherOptions} [options]
   */
  constructor({
    userAgent = DEFAULT_USER_AGENT,
    hostDelayMs = 1500,
    timeoutMs = 20000,
    maxBytes = 5_000_000,
    respectRobots = true,
    allowBrowser = false,
    allowFirecrawl = false,
    firecrawlApiKey = '',
    proxies = [],
    cache = null,
    fetchImpl = globalThis.fetch,
    log = () => {},
  } = {}) {
    this.userAgent = userAgent;
    this.hostDelayMs = Number.isFinite(hostDelayMs) && hostDelayMs >= 0 ? hostDelayMs : 1500;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20000;
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 5_000_000;
    this.respectRobots = Boolean(respectRobots);
    this.allowBrowser = Boolean(allowBrowser);
    this.allowFirecrawl = Boolean(allowFirecrawl);
    this.firecrawlApiKey = String(firecrawlApiKey || '').trim();
    this.proxies = Array.isArray(proxies) ? proxies.map((p) => String(p).trim()).filter(Boolean) : [];
    this.cache = cache || null;
    this.fetchImpl = fetchImpl;
    this.log = typeof log === 'function' ? log : () => {};

    this.robots = new RobotsCache({
      userAgent: this.userAgent,
      timeoutMs: Math.min(this.timeoutMs, 10_000),
      fetchImpl: this.fetchImpl,
      cache: this.cache,
    });

    /** @type {Map<string, number>} */
    this._hostNextSlot = new Map();
    this._proxyCursor = 0;

    /** @type {any} */
    this._browser = null;
    /** @type {Promise<any> | null} */
    this._browserPromise = null;
    this._playwrightUnavailable = false;
    this._playwrightMissingLogged = false;
    this._firecrawlExhausted = false;

    this.stats = {
      cache: 0,
      http: 0,
      browser: 0,
      firecrawl: 0,
      robots: 0,
      blocked: 0,
      errors: 0,
    };
  }

  /**
   * Claim the next per-host time slot before awaiting so concurrent callers
   * to the same host serialize cleanly rather than bursting together.
   * @param {string} host
   * @param {number} delayMs
   * @returns {Promise<void>}
   */
  async _waitForHost(host, delayMs) {
    if (!host || delayMs <= 0) return;

    // Periodic eviction prevents unbounded growth on large multi-host crawls.
    if (this._hostNextSlot.size > 20_000) {
      const cutoff = Date.now() - 10 * 60 * 1000;
      for (const [k, at] of this._hostNextSlot) {
        if (at < cutoff) this._hostNextSlot.delete(k);
      }
    }

    const now = Date.now();
    const prev = this._hostNextSlot.get(host) ?? 0;
    const slot = prev === 0 ? now : Math.max(now, prev + delayMs);
    this._hostNextSlot.set(host, slot);

    const waitMs = slot - now;
    if (waitMs > 0) await sleep(waitMs);
  }

  /**
   * @returns {{ server: string, username?: string, password?: string } | null}
   */
  _nextProxy() {
    if (this.proxies.length === 0) return null;
    const raw = this.proxies[this._proxyCursor % this.proxies.length];
    this._proxyCursor++;
    return parseProxyUrl(raw);
  }

  /**
   * Lazily import Playwright and launch one shared headless Chromium instance.
   * Gracefully returns null if Playwright is not installed.
   * @returns {Promise<any | null>}
   */
  async _getBrowser() {
    if (this._playwrightUnavailable) return null;
    if (this._browser) return this._browser;
    if (this._browserPromise) return this._browserPromise;

    this._browserPromise = (async () => {
      let pw;
      try {
        pw = await import('playwright');
      } catch {
        this._playwrightUnavailable = true;
        if (!this._playwrightMissingLogged) {
          this._playwrightMissingLogged = true;
          this.log('krwl: optional dependency "playwright" is not installed; skipping browser tier');
        }
        return null;
      }

      const chromium = pw?.chromium || pw?.default?.chromium;
      if (!chromium || typeof chromium.launch !== 'function') {
        this._playwrightUnavailable = true;
        if (!this._playwrightMissingLogged) {
          this._playwrightMissingLogged = true;
          this.log('krwl: playwright chromium launcher unavailable; skipping browser tier');
        }
        return null;
      }

      const launchOpts = {
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
        ...(this.proxies.length > 0 ? { proxy: { server: 'per-context' } } : {}),
      };
      this._browser = await chromium.launch(launchOpts);
      return this._browser;
    })().catch((err) => {
      this.log(`krwl: failed to launch headless browser: ${err?.message || err}`);
      return null;
    });

    const browser = await this._browserPromise;
    if (!browser) this._browserPromise = null;
    return browser;
  }

  /**
   * Tier 1: plain HTTP fetch using native fetch / injected fetchImpl.
   * @param {string} url
   * @param {{ timeoutMs: number, maxBytes: number }} opts
   * @returns {Promise<{ result: FetchResult, binarySkipped: boolean }>}
   */
  async _fetchHttp(url, { timeoutMs, maxBytes }) {
    const fetchedAt = nowIso();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError')),
      timeoutMs,
    );
    try {
      const res = await this.fetchImpl(url, {
        headers: {
          'User-Agent': this.userAgent,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.5,*/*;q=0.1',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        redirect: 'follow',
        signal: controller.signal,
      });

      const finalUrl = res.url || url;
      const status = Number(res.status) || 0;
      const contentType = getHeader(res.headers, 'content-type');

      if (!isTextualContentType(contentType)) {
        await res.body?.cancel?.().catch(() => {});
        return {
          binarySkipped: true,
          result: {
            url,
            finalUrl,
            status,
            ok: false,
            html: '',
            contentType,
            tier: 'http',
            blocked: false,
            blockReason: null,
            fetchedAt,
            error: `Unsupported content-type: ${contentType}`,
          },
        };
      }

      const { text, binary } = await readResponseTextCapped(res, maxBytes, contentType);
      if (binary) {
        return {
          binarySkipped: true,
          result: {
            url,
            finalUrl,
            status,
            ok: false,
            html: '',
            contentType: contentType || 'application/octet-stream',
            tier: 'http',
            blocked: false,
            blockReason: null,
            fetchedAt,
            error: 'Unsupported binary payload',
          },
        };
      }

      const block = looksBlocked(status, text, res.headers);
      if (block.blocked) {
        return {
          binarySkipped: false,
          result: {
            url,
            finalUrl,
            status,
            ok: false,
            html: '',
            contentType,
            tier: 'http',
            blocked: true,
            blockReason: block.reason,
            fetchedAt,
            error: `Blocked: ${block.reason}`,
          },
        };
      }

      const ok = status >= 200 && status < 300;
      return {
        binarySkipped: false,
        result: {
          url,
          finalUrl,
          status,
          ok,
          html: text,
          contentType,
          tier: 'http',
          blocked: false,
          blockReason: null,
          fetchedAt,
          error: ok ? null : `HTTP ${status}`,
        },
      };
    } catch (err) {
      return {
        binarySkipped: false,
        result: {
          url,
          finalUrl: url,
          status: 0,
          ok: false,
          html: '',
          contentType: '',
          tier: 'error',
          blocked: false,
          blockReason: null,
          fetchedAt,
          error: err?.message || String(err),
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Tier 2: render JS-shell pages with optional Playwright headless Chromium.
   * Never attempts to solve or bypass CAPTCHAs or anti-bot walls.
   * @param {string} url
   * @param {{ timeoutMs: number }} opts
   * @returns {Promise<FetchResult | null>}
   */
  async _fetchBrowser(url, { timeoutMs }) {
    const browser = await this._getBrowser();
    if (!browser) return null;

    let context = null;
    try {
      const proxy = this._nextProxy();
      context = await browser.newContext({
        userAgent: this.userAgent,
        viewport: { width: 1366, height: 900 },
        ignoreHTTPSErrors: false,
        ...(proxy ? { proxy } : {}),
      });

      await context.route('**/*', (route) => {
        const type = route.request().resourceType();
        if (type === 'image' || type === 'media' || type === 'font') {
          return route.abort();
        }
        return route.continue();
      });

      const page = await context.newPage();
      const response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
      });
      await page.waitForLoadState('networkidle', { timeout: Math.min(3000, timeoutMs) }).catch(() => {});

      const html = await page.content();
      const status = response?.status?.() ?? 200;
      const finalUrl = page.url() || url;
      const headers = response?.headers?.() || {};
      const contentType = getHeader(headers, 'content-type') || 'text/html; charset=utf-8';
      const fetchedAt = nowIso();

      const block = looksBlocked(status, html, headers);
      if (block.blocked) {
        return {
          url,
          finalUrl,
          status,
          ok: false,
          html: '',
          contentType,
          tier: 'browser',
          blocked: true,
          blockReason: block.reason,
          fetchedAt,
          error: `Blocked: ${block.reason}`,
        };
      }

      const ok = status >= 200 && status < 300 && html.trim().length > 0;
      return {
        url,
        finalUrl,
        status,
        ok,
        html: ok ? html : '',
        contentType,
        tier: 'browser',
        blocked: false,
        blockReason: null,
        fetchedAt,
        error: ok ? null : `Browser fetch returned HTTP ${status}`,
      };
    } catch (err) {
      this.log(`krwl: browser fetch failed for ${url}: ${err?.message || err}`);
      return null;
    } finally {
      if (context) await context.close().catch(() => {});
    }
  }

  /**
   * Tier 3: optional Firecrawl v1 scrape fallback when Tiers 1–2 failed to produce HTML.
   * @param {string} url
   * @param {{ timeoutMs: number }} opts
   * @returns {Promise<FetchResult | null>}
   */
  async _fetchFirecrawl(url, { timeoutMs }) {
    if (!this.firecrawlApiKey || this._firecrawlExhausted) return null;

    const fetchedAt = nowIso();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException(`Firecrawl timed out after ${timeoutMs}ms`, 'TimeoutError')),
      timeoutMs,
    );
    try {
      const res = await this.fetchImpl('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.firecrawlApiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          url,
          formats: ['rawHtml', 'html'],
        }),
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 402) {
        this._firecrawlExhausted = true;
        await res.body?.cancel?.().catch(() => {});
        this.log('krwl: firecrawl API key invalid or credits exhausted; disabling firecrawl tier');
        return null;
      }

      const rawText = await res.text();
      if (!res.ok) {
        this.log(`krwl: firecrawl returned HTTP ${res.status} for ${url}`);
        return null;
      }

      const parsed = safeJsonParse(rawText, null);
      const html = parsed?.data?.rawHtml || parsed?.data?.html || '';
      if (!html || typeof html !== 'string') return null;

      const status = Number(parsed?.data?.metadata?.statusCode) || 200;
      const finalUrl = parsed?.data?.metadata?.sourceURL || url;

      const block = looksBlocked(status, html, null);
      if (block.blocked) {
        return {
          url,
          finalUrl,
          status,
          ok: false,
          html: '',
          contentType: 'text/html',
          tier: 'firecrawl',
          blocked: true,
          blockReason: block.reason,
          fetchedAt,
          error: `Blocked: ${block.reason}`,
        };
      }

      return {
        url,
        finalUrl,
        status,
        ok: true,
        html,
        contentType: 'text/html; charset=utf-8',
        tier: 'firecrawl',
        blocked: false,
        blockReason: null,
        fetchedAt,
        error: null,
      };
    } catch (err) {
      this.log(`krwl: firecrawl fallback failed for ${url}: ${err?.message || err}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fetch a URL through cache -> robots -> rate governor -> HTTP -> optional Browser -> optional Firecrawl.
   * Never throws; all errors are returned cleanly in the structured `FetchResult`.
   *
   * @param {string} url
   * @param {FetchCallOptions} [opts]
   * @returns {Promise<FetchResult>}
   */
  async fetch(url, opts = {}) {
    const normalized = normalizeUrl(url);
    if (!normalized) {
      this.stats.errors++;
      return {
        url: String(url ?? ''),
        finalUrl: String(url ?? ''),
        status: 0,
        ok: false,
        html: '',
        contentType: '',
        tier: 'error',
        blocked: false,
        blockReason: null,
        fetchedAt: nowIso(),
        error: 'Invalid URL',
      };
    }

    const fresh = Boolean(opts.fresh);
    const respectRobots =
      opts.respectRobots !== undefined ? Boolean(opts.respectRobots) : this.respectRobots;
    const allowBrowser =
      opts.allowBrowser !== undefined ? Boolean(opts.allowBrowser) : this.allowBrowser;
    const allowFirecrawl =
      opts.allowFirecrawl !== undefined ? Boolean(opts.allowFirecrawl) : this.allowFirecrawl;
    const timeoutMs =
      Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : this.timeoutMs;
    const maxBytes =
      Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : this.maxBytes;

    // 0. DiskCache lookup.
    if (!fresh && this.cache) {
      const hit = this.cache.get('pages', normalized);
      if (hit && typeof hit.html === 'string' && hit.html.length > 0 && !hit.blocked) {
        this.stats.cache++;
        return {
          url: normalized,
          finalUrl: hit.finalUrl || normalized,
          status: Number(hit.status) || 200,
          ok: true,
          html: hit.html,
          contentType: hit.contentType || 'text/html',
          tier: 'cache',
          blocked: false,
          blockReason: null,
          fetchedAt: hit.fetchedAt || nowIso(),
          error: null,
        };
      }
    }

    // 1. Robots.txt policy check and crawl-delay lookup.
    let effectiveDelayMs = this.hostDelayMs;
    if (respectRobots) {
      const robotsCheck = await this.robots.check(normalized);
      if (!robotsCheck.allowed) {
        this.stats.robots++;
        this.log(`krwl: disallowed by robots.txt: ${normalized}`);
        return {
          url: normalized,
          finalUrl: normalized,
          status: 0,
          ok: false,
          html: '',
          contentType: '',
          tier: 'robots',
          blocked: false,
          blockReason: null,
          fetchedAt: nowIso(),
          error: 'Disallowed by robots.txt',
        };
      }
      if (robotsCheck.crawlDelayMs !== null && robotsCheck.crawlDelayMs > 0) {
        effectiveDelayMs = Math.max(
          this.hostDelayMs,
          Math.min(robotsCheck.crawlDelayMs, MAX_CRAWL_DELAY_MS),
        );
      }
    }

    // 2. Per-host politeness rate governor.
    const host = new URL(normalized).hostname.toLowerCase();
    await this._waitForHost(host, effectiveDelayMs);

    // 3. Tier 1: plain HTTP.
    const { result: httpResult, binarySkipped } = await this._fetchHttp(normalized, {
      timeoutMs,
      maxBytes,
    });
    let finalResult = httpResult;

    // Anti-bot / CAPTCHA wall: report cleanly and never attempt bypasses.
    if (finalResult.blocked) {
      this.stats.blocked++;
      return finalResult;
    }

    // Binary content rejected cleanly: do not escalate to browser or Firecrawl.
    if (binarySkipped) {
      return finalResult;
    }

    // 4. Tier 2: headless browser ONLY when HTTP returned a 2xx JS shell or empty 2xx body.
    const needsJsRender =
      finalResult.ok && (!finalResult.html.trim() || looksLikeJsShell(finalResult.html));
    if (allowBrowser && needsJsRender) {
      const browserResult = await this._fetchBrowser(normalized, { timeoutMs });
      if (browserResult) {
        if (browserResult.blocked) {
          this.stats.blocked++;
          return browserResult;
        }
        if (browserResult.ok && browserResult.html.trim()) {
          finalResult = browserResult;
        }
      }
    }

    // 5. Tier 3: optional Firecrawl fallback if Tiers 1-2 failed to retrieve usable HTML
    //    (never on blocked/challenged pages, robots denials, binary skips, or definitive 404/410).
    const isDefinitiveMissing = finalResult.status === 404 || finalResult.status === 410;
    const stillUnusable =
      !finalResult.ok || !finalResult.html.trim() || looksLikeJsShell(finalResult.html);

    if (allowFirecrawl && this.firecrawlApiKey && !isDefinitiveMissing && stillUnusable) {
      const fcResult = await this._fetchFirecrawl(normalized, { timeoutMs });
      if (fcResult) {
        if (fcResult.blocked) {
          this.stats.blocked++;
          return fcResult;
        }
        if (fcResult.ok && fcResult.html.trim()) {
          finalResult = fcResult;
        }
      }
    }

    // Update stats and cache successful non-blocked HTML/XML responses.
    if (finalResult.ok && !finalResult.blocked && finalResult.html.length > 0) {
      if (finalResult.tier === 'http') this.stats.http++;
      else if (finalResult.tier === 'browser') this.stats.browser++;
      else if (finalResult.tier === 'firecrawl') this.stats.firecrawl++;

      if (this.cache) {
        this.cache.set('pages', normalized, {
          url: finalResult.url,
          finalUrl: finalResult.finalUrl,
          status: finalResult.status,
          contentType: finalResult.contentType,
          html: finalResult.html,
          fetchedAt: finalResult.fetchedAt,
        });
      }
    } else if (finalResult.tier === 'error') {
      this.stats.errors++;
    }

    return finalResult;
  }

  /**
   * Close the shared headless Playwright browser if one was launched.
   * @returns {Promise<void>}
   */
  async close() {
    const pending = this._browserPromise;
    let browser = this._browser;
    this._browser = null;
    this._browserPromise = null;

    if (!browser && pending) {
      browser = await pending.catch(() => null);
    }
    if (browser && typeof browser.close === 'function') {
      await browser.close().catch(() => {});
    }
  }
}
