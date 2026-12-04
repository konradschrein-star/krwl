import { normalizeUrl, registrableHost } from './util.js';
import { decodeEntities, extractLinks, htmlToText, parseAttributes, stripNonContent } from './html.js';

/**
 * @typedef {object} NormalizedSocial
 * @property {'instagram' | 'facebook' | 'linkedin' | 'x' | 'tiktok' | 'youtube' | 'threads' | 'whatsapp'} platform
 * @property {string} url Canonical profile URL
 * @property {string | null} handle Platform handle without leading `@` (lowercase for case-insensitive platforms; exact case for YouTube channel IDs), or null if unavailable
 */

/**
 * @typedef {object} HandleProfile
 * @property {string} handle Lowercased handle without leading `@` (e.g. `"tierheimberlin"`)
 * @property {string} url Canonical profile URL (e.g. `"https://instagram.com/tierheimberlin"`)
 */

/**
 * @typedef {object} ExtractedSocials
 * @property {HandleProfile[]} instagram
 * @property {string[]} facebook
 * @property {string[]} linkedin
 * @property {string[]} x
 * @property {HandleProfile[]} tiktok
 * @property {string[]} youtube
 * @property {HandleProfile[]} threads
 * @property {string[]} whatsapp
 * @property {NormalizedSocial[]} all
 */

const FILE_EXT_RE = /\.(?:html?|php|aspx?|jsp|js|mjs|css|json|xml|png|jpe?g|svg|webp|gif|ico|pdf|mp4|webm)$/i;

const IG_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
  'mobile.instagram.com',
  'instagr.am',
  'www.instagr.am',
]);

const IG_EXCLUDED_SEGMENTS = new Set([
  'p', 'reel', 'reels', 'tv', 'stories', 'story', 'explore', 'accounts', 'account',
  'direct', 'legal', 'about', 'developer', 'developers', 'sharer', 'sharer.php',
  'share', 'embed', 'static', 'oauth', 'challenge', 'privacy', 'terms', 'help',
  'press', 'api', 'graphql', 'web', 'directory', 'locations', 'tags', 'nametag',
  'download', 'lite', 'create', 'emails', 'session', 'login', 'signup', 'register',
  'data', 'blog', 'business', 'creators', 'ads', 'shop', 'shopping', 'broadcast',
  'channel', 's', 'u', 'v', 'ar', 'instagram',
]);

const IG_BLOCKED_SUBSEGMENTS = new Set(['p', 'reel', 'reels', 'tv', 'stories', 'story', 'embed']);

const FB_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'mobile.facebook.com',
  'mbasic.facebook.com',
  'web.facebook.com',
  'fb.com',
  'www.fb.com',
  'fb.me',
  'www.fb.me',
]);

const FB_LOCALE_HOST_RE = /^[a-z]{2}-[a-z]{2}\.facebook\.com$/;

const FB_EXCLUDED_SEGMENTS = new Set([
  'sharer', 'sharer.php', 'share', 'share.php', 'dialog', 'plugins', 'tr',
  'events', 'policies', 'privacy', 'watch', 'login', 'login.php', 'reg', 'r.php',
  'help', 'legal', 'terms', 'about', 'ads', 'hashtag', 'search', 'marketplace',
  'gaming', 'reels', 'reel', 'stories', 'story.php', 'photo', 'photo.php',
  'video', 'video.php', 'permalink.php', 'notes', 'ajax', 'connect', 'widgets',
  'cookie', 'cookies', 'settings', 'checkpoint', 'recover', 'home.php', 'flx',
  'l.php', 'business', 'developers', 'facebook', 'media', 'messages',
]);

const FB_CONTENT_SUBSEGMENTS = new Set(['posts', 'videos', 'photos', 'reels', 'permalink', 'events']);

const LINKEDIN_HOST_RE = /^(?:(?:www|m|mobile|[a-z]{2})\.)?linkedin\.com$/;
const LINKEDIN_PROFILE_TYPES = new Set(['company', 'in', 'school', 'showcase']);
const LINKEDIN_JUNK_SLUGS = new Set([
  'setup', 'login', 'signup', 'unavailable', 'about', 'posts', 'jobs', 'feed', 'sharing',
]);

const X_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
]);

const X_EXCLUDED_SEGMENTS = new Set([
  'intent', 'share', 'home', 'search', 'hashtag', 'i', 'explore', 'notifications',
  'messages', 'settings', 'compose', 'login', 'logout', 'signup', 'account', 'tos',
  'privacy', 'about', 'help', 'download', 'jobs', 'status', 'statuses', 'widgets',
  'oauth', '1.1', '2', 'lang', 'en', 'de', 'fr', 'es', 'it', 'nl', 'rules',
  'who_to_follow', 'twitter', 'x',
]);

const TIKTOK_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'mobile.tiktok.com',
]);

const YT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'mobile.youtube.com',
]);

const YT_EXCLUDED_SEGMENTS = new Set([
  'watch', 'embed', 'shorts', 'playlist', 'results', 'feed', 'gaming', 'live',
  'premium', 'about', 'howyoutubeworks', 't', 'account', 'signin', 'logout',
  'redirect', 'attribution_link', 'share', 'clip', 'post', 'hashtag',
  'channel_switcher', 'select_site', 'create_channel', 'upload', 's', 'v',
  'paid_memberships', 'new', 'youtube', 'creators', 'ads',
]);

const THREADS_HOSTS = new Set([
  'threads.net',
  'www.threads.net',
  'threads.com',
  'www.threads.com',
]);

const WHATSAPP_HOSTS = new Set([
  'wa.me',
  'www.wa.me',
  'api.whatsapp.com',
  'chat.whatsapp.com',
  'web.whatsapp.com',
]);

/**
 * Generic CMS / platform handles that frequently leak from theme footers or meta tags.
 * Filtered out unless the crawled site itself belongs to that vendor.
 */
const BOILERPLATE_HANDLES = new Set([
  'instagram', 'facebook', 'twitter', 'youtube', 'tiktok', 'linkedin', 'whatsapp', 'threads',
  'wordpress', 'wordpressdotcom', 'wix', 'squarespace', 'shopify', 'jimdo',
  'webflow', 'elementor', 'yoast', 'godaddy', 'ionos', 'strato',
]);

const PLAIN_SOCIAL_URL_RE =
  /(?:https?:\/\/)?(?:(?:www|m|mobile|mbasic|web|api|chat|[a-z]{2}(?:-[a-z]{2})?)\.)?(?:instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|linkedin\.com|x\.com|twitter\.com|tiktok\.com|youtube\.com|threads\.net|threads\.com|wa\.me)\/[^\s"'<>()[\]{},;]+/gi;

const IG_TEXT_MENTION_RE =
  /(?:instagram|insta|\big\b)\s*(?:account|profil|profile|handle|page|seite|auf|unter|at)?\s*[:\-–—]?\s*@([a-zA-Z0-9._]{1,30})(?![a-zA-Z0-9._@])/gi;

/**
 * Validate an Instagram / Threads handle (without leading `@`).
 * Rules: 1-30 chars of `[a-zA-Z0-9._]`, at least one alphanumeric, no leading/trailing `.`, no `..`, not a filename or reserved route.
 * @param {string} raw
 * @returns {string | null} Lowercased valid handle, or null.
 */
function validateInstagramHandle(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^@/, '');
  if (cleaned.length < 1 || cleaned.length > 30) return null;
  if (!/^[a-zA-Z0-9._]+$/.test(cleaned)) return null;
  if (!/[a-zA-Z0-9]/.test(cleaned)) return null;
  if (cleaned.startsWith('.') || cleaned.endsWith('.') || cleaned.includes('..')) return null;
  if (FILE_EXT_RE.test(cleaned)) return null;
  const lower = cleaned.toLowerCase();
  if (IG_EXCLUDED_SEGMENTS.has(lower)) return null;
  return lower;
}

/**
 * Validate a TikTok handle (without leading `@`).
 * @param {string} raw
 * @returns {string | null}
 */
function validateTikTokHandle(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^@/, '');
  if (cleaned.length < 2 || cleaned.length > 24) return null;
  if (!/^[a-zA-Z0-9._]+$/.test(cleaned)) return null;
  if (!/[a-zA-Z0-9]/.test(cleaned)) return null;
  if (cleaned.startsWith('.') || cleaned.endsWith('.') || cleaned.includes('..')) return null;
  if (FILE_EXT_RE.test(cleaned)) return null;
  return cleaned.toLowerCase();
}

/**
 * Validate an X / Twitter handle (without leading `@`).
 * @param {string} raw
 * @returns {string | null}
 */
function validateXHandle(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^@/, '');
  if (!/^[a-zA-Z0-9_]{1,15}$/.test(cleaned)) return null;
  const lower = cleaned.toLowerCase();
  if (X_EXCLUDED_SEGMENTS.has(lower)) return null;
  return lower;
}

/**
 * Decode a path segment safely without throwing on malformed percent escapes.
 * @param {string} seg
 * @returns {string}
 */
function safeDecodeSegment(seg) {
  try {
    return decodeURIComponent(seg).trim();
  } catch {
    return seg.trim();
  }
}

/**
 * Parse and normalize a social media profile URL into a canonical descriptor.
 * Returns `null` for non-social URLs, share/intent widgets, single post/reel/video links,
 * or invalid handles.
 *
 * Handle convention: `handle` never includes a leading `@` (e.g. `"tierheimberlin"`).
 *
 * @param {string | null | undefined} rawUrl
 * @returns {NormalizedSocial | null}
 */
export function normalizeSocialUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;

  let cleaned = decodeEntities(rawUrl).trim();
  if (!cleaned) return null;

  // Handle legacy Twitter hashbang URLs (`twitter.com/#!/handle`) before normalizeUrl strips `#`.
  cleaned = cleaned.replace(/\/#!\//, '/');

  const norm = normalizeUrl(cleaned);
  if (!norm) return null;

  let u;
  try {
    u = new URL(norm);
  } catch {
    return null;
  }

  const host = u.hostname.toLowerCase();
  const segments = u.pathname
    .split('/')
    .map(safeDecodeSegment)
    .filter(Boolean);

  // --- Instagram ---
  if (IG_HOSTS.has(host)) {
    if (segments.length === 0) return null;
    const seg0Lower = segments[0].toLowerCase();

    // Universal profile redirect: instagram.com/_u/<handle>
    if (seg0Lower === '_u') {
      if (segments.length !== 2) return null;
      const handle = validateInstagramHandle(segments[1]);
      if (!handle) return null;
      return { platform: 'instagram', url: `https://instagram.com/${handle}`, handle };
    }

    if (IG_EXCLUDED_SEGMENTS.has(seg0Lower)) return null;
    if (segments.length > 1) {
      // Reject post, reel, story, TV, embed, and other non-profile paths.
      if (segments.some((s) => IG_BLOCKED_SUBSEGMENTS.has(s.toLowerCase()))) return null;
      return null;
    }

    const handle = validateInstagramHandle(segments[0]);
    if (!handle) return null;
    return { platform: 'instagram', url: `https://instagram.com/${handle}`, handle };
  }

  // --- Facebook ---
  if (FB_HOSTS.has(host) || FB_LOCALE_HOST_RE.test(host)) {
    if (segments.length === 0) return null;
    const seg0 = segments[0];
    const seg0Lower = seg0.toLowerCase();

    if (seg0Lower === 'profile.php') {
      const id = (u.searchParams.get('id') || '').trim();
      if (!/^\d{5,25}$/.test(id)) return null;
      return {
        platform: 'facebook',
        url: `https://facebook.com/profile.php?id=${id}`,
        handle: id,
      };
    }

    if (FB_EXCLUDED_SEGMENTS.has(seg0Lower)) return null;

    if (seg0Lower === 'pg') {
      const slug = segments[1];
      if (!slug || FB_EXCLUDED_SEGMENTS.has(slug.toLowerCase()) || FILE_EXT_RE.test(slug)) return null;
      return {
        platform: 'facebook',
        url: `https://facebook.com/${slug}`,
        handle: slug.toLowerCase(),
      };
    }

    if (seg0Lower === 'pages' || seg0Lower === 'people') {
      if (segments.length < 2) return null;
      if (segments.some((s) => FB_CONTENT_SUBSEGMENTS.has(s.toLowerCase()))) return null;
      const cleanPath = segments.slice(0, Math.min(segments.length, 4)).join('/');
      const nameSeg = segments[1] === 'category' && segments[3] ? segments[3] : segments[1];
      return {
        platform: 'facebook',
        url: `https://facebook.com/${cleanPath}`,
        handle: nameSeg ? nameSeg.toLowerCase() : null,
      };
    }

    if (seg0Lower === 'groups') {
      const slug = segments[1];
      if (!slug || FILE_EXT_RE.test(slug)) return null;
      if (segments.length > 2 && FB_CONTENT_SUBSEGMENTS.has(segments[2].toLowerCase())) return null;
      return {
        platform: 'facebook',
        url: `https://facebook.com/groups/${slug}`,
        handle: slug.toLowerCase(),
      };
    }

    if (FILE_EXT_RE.test(seg0)) return null;
    if (segments.length > 1) {
      const seg1Lower = segments[1].toLowerCase();
      if (FB_CONTENT_SUBSEGMENTS.has(seg1Lower)) return null;
      if (seg1Lower !== 'about' && seg1Lower !== 'info') return null;
    }

    return {
      platform: 'facebook',
      url: `https://facebook.com/${seg0}`,
      handle: seg0.toLowerCase(),
    };
  }

  // --- LinkedIn ---
  if (LINKEDIN_HOST_RE.test(host)) {
    if (segments.length < 2) return null;
    const kind = segments[0].toLowerCase();
    if (!LINKEDIN_PROFILE_TYPES.has(kind)) return null;
    const slug = segments[1];
    if (!slug || slug.length > 100 || FILE_EXT_RE.test(slug)) return null;
    if (LINKEDIN_JUNK_SLUGS.has(slug.toLowerCase())) return null;
    return {
      platform: 'linkedin',
      url: `https://linkedin.com/${kind}/${slug}`,
      handle: slug.toLowerCase(),
    };
  }

  // --- X / Twitter ---
  if (X_HOSTS.has(host)) {
    if (segments.length === 0) return null;
    const seg0Lower = segments[0].toLowerCase();
    if (X_EXCLUDED_SEGMENTS.has(seg0Lower)) return null;
    if (segments.length > 1) {
      // Skip tweet links (/<user>/status/...) and sub-resources.
      return null;
    }
    const handle = validateXHandle(segments[0]);
    if (!handle) return null;
    return {
      platform: 'x',
      url: `https://x.com/${handle}`,
      handle,
    };
  }

  // --- TikTok ---
  if (TIKTOK_HOSTS.has(host)) {
    if (segments.length === 0) return null;
    if (!segments[0].startsWith('@')) return null;
    const handle = validateTikTokHandle(segments[0]);
    if (!handle) return null;
    return {
      platform: 'tiktok',
      url: `https://tiktok.com/@${handle}`,
      handle,
    };
  }

  // --- YouTube ---
  if (YT_HOSTS.has(host)) {
    if (segments.length === 0) return null;
    const seg0 = segments[0];
    const seg0Lower = seg0.toLowerCase();
    if (YT_EXCLUDED_SEGMENTS.has(seg0Lower)) return null;

    if (seg0.startsWith('@')) {
      const rawHandle = seg0.slice(1);
      if (!/^[a-zA-Z0-9._-]{2,30}$/.test(rawHandle) || FILE_EXT_RE.test(rawHandle)) return null;
      const handle = rawHandle.toLowerCase();
      return {
        platform: 'youtube',
        url: `https://youtube.com/@${handle}`,
        handle,
      };
    }

    if (seg0Lower === 'channel') {
      const id = segments[1];
      if (!id || !/^UC[a-zA-Z0-9_-]{16,32}$/.test(id)) return null;
      return {
        platform: 'youtube',
        url: `https://youtube.com/channel/${id}`,
        handle: id,
      };
    }

    if (seg0Lower === 'c' || seg0Lower === 'user') {
      const slug = segments[1];
      if (!slug || !/^[a-zA-Z0-9._-]{2,60}$/.test(slug) || FILE_EXT_RE.test(slug)) return null;
      return {
        platform: 'youtube',
        url: `https://youtube.com/${seg0Lower}/${slug}`,
        handle: slug.toLowerCase(),
      };
    }

    // Legacy single-segment custom vanity channel URL (e.g. youtube.com/tierheimberlin)
    if (segments.length === 1 && /^[a-zA-Z0-9._-]{3,50}$/.test(seg0) && !FILE_EXT_RE.test(seg0)) {
      return {
        platform: 'youtube',
        url: `https://youtube.com/${seg0}`,
        handle: seg0.toLowerCase(),
      };
    }

    return null;
  }

  // --- Threads ---
  if (THREADS_HOSTS.has(host)) {
    if (segments.length === 0) return null;
    if (!segments[0].startsWith('@')) return null;
    if (segments.length > 1) return null;
    const handle = validateInstagramHandle(segments[0]);
    if (!handle) return null;
    return {
      platform: 'threads',
      url: `https://threads.net/@${handle}`,
      handle,
    };
  }

  // --- WhatsApp ---
  if (WHATSAPP_HOSTS.has(host)) {
    if (host === 'wa.me' || host === 'www.wa.me') {
      if (segments.length === 0) return null;
      if (segments[0].toLowerCase() === 'message' && segments[1] && /^[a-zA-Z0-9]{8,40}$/.test(segments[1])) {
        return {
          platform: 'whatsapp',
          url: `https://wa.me/message/${segments[1]}`,
          handle: segments[1],
        };
      }
      const digits = segments[0].replace(/\D/g, '');
      if (digits.length < 7 || digits.length > 15) return null;
      return {
        platform: 'whatsapp',
        url: `https://wa.me/${digits}`,
        handle: digits,
      };
    }

    if (host === 'api.whatsapp.com' || host === 'web.whatsapp.com') {
      const phone = (u.searchParams.get('phone') || '').replace(/\D/g, '');
      // Reject share buttons like api.whatsapp.com/send?text=... without a phone number
      if (phone.length < 7 || phone.length > 15) return null;
      return {
        platform: 'whatsapp',
        url: `https://wa.me/${phone}`,
        handle: phone,
      };
    }

    if (host === 'chat.whatsapp.com') {
      const invite = segments[0];
      if (!invite || !/^[a-zA-Z0-9]{15,40}$/.test(invite)) return null;
      return {
        platform: 'whatsapp',
        url: `https://chat.whatsapp.com/${invite}`,
        handle: invite,
      };
    }
  }

  return null;
}

/**
 * Extract a canonical Instagram handle and URL from an Instagram URL, a text snippet
 * containing an Instagram URL or explicit mention (`Instagram: @handle`, `IG: @handle`),
 * or a standalone `@handle` string.
 *
 * Returns `{ handle, url }` where `handle` is lowercased without a leading `@`
 * (e.g. `"tierheimberlin"`), or `null` if no valid Instagram profile is found.
 *
 * @param {string | null | undefined} urlOrText
 * @returns {HandleProfile | null}
 */
export function extractInstagramHandle(urlOrText) {
  if (!urlOrText || typeof urlOrText !== 'string') return null;
  const input = decodeEntities(urlOrText).trim();
  if (!input) return null;

  // 1. Direct URL parse (if the entire input is a single URL token, do not strip trailing dots)
  if (!/\s/.test(input)) {
    const direct = normalizeSocialUrl(input);
    if (direct && direct.platform === 'instagram' && direct.handle) {
      return { handle: direct.handle, url: direct.url };
    }
    if (/^(?:https?:\/\/|(?:www\.|m\.|mobile\.)?(?:instagram\.com|instagr\.am)\/)/i.test(input)) {
      return null;
    }
  }

  // 2. Standalone `@handle` (reject email addresses and multi-word strings)
  if (/^@[a-zA-Z0-9._]{1,30}$/.test(input)) {
    const handle = validateInstagramHandle(input);
    if (handle) return { handle, url: `https://instagram.com/${handle}` };
    return null;
  }

  // 3. Embedded instagram.com / instagr.am URL inside prose
  const urlRe = /(?:https?:\/\/)?(?:(?:www|m|mobile)\.)?(?:instagram\.com|instagr\.am)\/[^\s"'<>()[\]{},;]+/gi;
  let match;
  while ((match = urlRe.exec(input))) {
    const rawCandidate = match[0].replace(/[.,;:!?)}\]]+$/, '');
    const candidate = normalizeSocialUrl(rawCandidate);
    if (candidate && candidate.platform === 'instagram' && candidate.handle) {
      return { handle: candidate.handle, url: candidate.url };
    }
  }

  // 4. Explicit Instagram mention in text ("Instagram: @tierheimberlin", "IG @tierheim")
  IG_TEXT_MENTION_RE.lastIndex = 0;
  while ((match = IG_TEXT_MENTION_RE.exec(input))) {
    const handle = validateInstagramHandle(match[1]);
    if (handle) return { handle, url: `https://instagram.com/${handle}` };
  }

  return null;
}

/**
 * Compute a lightweight normalized brand key from a hostname for profile ranking.
 * @param {string | undefined} baseUrl
 * @returns {string}
 */
function brandKeyOf(baseUrl) {
  const reg = registrableHost(baseUrl);
  if (!reg) return '';
  return reg.split('.')[0].replace(/[^a-z0-9]/g, '').toLowerCase();
}

/**
 * Check whether a social handle looks like a generic CMS/platform vendor credit
 * rather than the crawled site's own social profile.
 * @param {string | null} handle
 * @param {string} siteBrand
 * @returns {boolean}
 */
function isBoilerplateHandle(handle, siteBrand) {
  if (!handle) return false;
  const key = handle.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!BOILERPLATE_HANDLES.has(key)) return false;
  if (siteBrand && (siteBrand === key || siteBrand.includes(key))) return false;
  return true;
}

/**
 * Compute brand-affinity bonus so the site's own profile outranks partner or agency credits.
 * @param {string | null} handle
 * @param {string} siteBrand
 * @returns {number}
 */
function brandBonus(handle, siteBrand) {
  if (!handle || !siteBrand || siteBrand.length < 4) return 0;
  const h = handle.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!h || h.length < 3) return 0;
  if (h === siteBrand) return 5;
  if (h.includes(siteBrand) || (h.length >= 4 && siteBrand.includes(h))) return 3;
  // Shared leading prefix of at least 5 chars (e.g. `tierheimberlin` vs `tierheimberlinev`)
  let prefix = 0;
  while (prefix < h.length && prefix < siteBrand.length && h[prefix] === siteBrand[prefix]) {
    prefix += 1;
  }
  return prefix >= 5 ? 2 : 0;
}

/**
 * Extract, normalize, deduplicate, and rank social media profiles from HTML,
 * meta tags, visible text, and optional extra URLs (such as JSON-LD `sameAs`).
 *
 * Handle convention: `handle` never includes a leading `@` (e.g. `"tierheimberlin"`).
 *
 * @param {string | null | undefined} html
 * @param {string} [baseUrl]
 * @param {readonly string[]} [extraUrls=[]]
 * @returns {ExtractedSocials}
 */
export function extractSocials(html, baseUrl, extraUrls = []) {
  const siteBrand = brandKeyOf(baseUrl);

  /** @type {Map<string, { item: NormalizedSocial, score: number, order: number }>} */
  const ranked = new Map();
  let seq = 0;

  /**
   * Record a normalized social profile candidate with a relevance weight.
   * @param {NormalizedSocial | null} item
   * @param {number} weight
   */
  const record = (item, weight) => {
    if (!item) return;
    if (isBoilerplateHandle(item.handle, siteBrand)) return;

    const dedupeKey = `${item.platform}:${item.url.toLowerCase()}`;
    const existing = ranked.get(dedupeKey);
    if (existing) {
      existing.score += weight;
      return;
    }
    const affinity = brandBonus(item.handle, siteBrand);
    ranked.set(dedupeKey, {
      item,
      score: weight + affinity,
      order: seq++,
    });
  };

  // 1. Extra URLs (e.g. JSON-LD `sameAs`) — highest trust
  if (Array.isArray(extraUrls)) {
    for (const raw of extraUrls) {
      record(normalizeSocialUrl(raw), 4);
    }
  }

  if (html && typeof html === 'string') {
    // 2. Anchor links (`<a href>`)
    const links = extractLinks(html, baseUrl);
    for (const link of links) {
      const normalized = normalizeSocialUrl(link.href);
      if (!normalized) continue;
      const relTokens = link.rel.split(/\s+/).filter(Boolean);
      const relBonus = relTokens.includes('me') ? 2 : 0;
      record(normalized, 3 + relBonus);
    }

    // 3. Meta tags (`twitter:site`, `twitter:creator`, `og:see_also`, `article:publisher`)
    const cleanHtml = stripNonContent(html, ['script', 'style', 'template']);
    const metaRe = /<meta\b([^>]*)>/gi;
    let m;
    while ((m = metaRe.exec(cleanHtml))) {
      const attrs = parseAttributes(m[1]);
      const key = (attrs.property || attrs.name || '').toLowerCase().trim();
      const content = decodeEntities(attrs.content || '').trim();
      if (!key || !content) continue;

      if (key === 'twitter:site' || key === 'twitter:creator') {
        const handle = validateXHandle(content);
        if (handle) {
          record({ platform: 'x', url: `https://x.com/${handle}`, handle }, 2);
        } else {
          record(normalizeSocialUrl(content), 2);
        }
      } else if (key === 'og:see_also' || key === 'article:publisher' || key === 'article:author') {
        record(normalizeSocialUrl(content), 2);
      }
    }

    // 4. Plain social URLs inside visible text and non-script markup
    const text = htmlToText(html);
    PLAIN_SOCIAL_URL_RE.lastIndex = 0;
    while ((m = PLAIN_SOCIAL_URL_RE.exec(text))) {
      const cleanedUrl = m[0].replace(/[.,;:!?)}\]]+$/, '');
      record(normalizeSocialUrl(cleanedUrl), 1);
    }

    // 5. Explicit Instagram handle mentions in text ("Instagram: @tierheimberlin")
    IG_TEXT_MENTION_RE.lastIndex = 0;
    while ((m = IG_TEXT_MENTION_RE.exec(text))) {
      const handle = validateInstagramHandle(m[1]);
      if (handle) {
        record({ platform: 'instagram', url: `https://instagram.com/${handle}`, handle }, 1);
      }
    }
  }

  const sorted = [...ranked.values()]
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((entry) => entry.item);

  /** @type {ExtractedSocials} */
  const out = {
    instagram: [],
    facebook: [],
    linkedin: [],
    x: [],
    tiktok: [],
    youtube: [],
    threads: [],
    whatsapp: [],
    all: sorted,
  };

  for (const item of sorted) {
    switch (item.platform) {
      case 'instagram':
        if (item.handle) out.instagram.push({ handle: item.handle, url: item.url });
        break;
      case 'facebook':
        out.facebook.push(item.url);
        break;
      case 'linkedin':
        out.linkedin.push(item.url);
        break;
      case 'x':
        out.x.push(item.url);
        break;
      case 'tiktok':
        if (item.handle) out.tiktok.push({ handle: item.handle, url: item.url });
        break;
      case 'youtube':
        out.youtube.push(item.url);
        break;
      case 'threads':
        if (item.handle) out.threads.push({ handle: item.handle, url: item.url });
        break;
      case 'whatsapp':
        out.whatsapp.push(item.url);
        break;
      default:
        break;
    }
  }

  return out;
}
