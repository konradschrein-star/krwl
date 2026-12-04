import { normalizeUrl, uniqStrings } from '../core/util.js';

/**
 * @typedef {{ isArtefact: boolean, reason: string | null }} NameArtefactResult
 * @typedef {{ parked: boolean, reason: string | null }} ParkedResult
 * @typedef {{ score: number, flags: string[], publishable: boolean }} QualityAssessment
 */

/**
 * Anchored patterns matching anti-bot interstitials, HTTP error pages,
 * domain parking titles, and generic boilerplate titles.
 * Anchoring avoids false positives on real business names such as
 * "Challenge Consulting", "Momentum Fitness", or "Home Instead Care".
 *
 * @type {Array<[RegExp, string, boolean]>} tuple of [pattern, reason, isHardBlock]
 */
const NAME_ARTEFACT_PATTERNS = [
  // Cloudflare & WAF / bot verification interstitials
  [/^just a moment\b/i, 'cloudflare_challenge', true],
  [/^attention required\b/i, 'cloudflare_challenge', true],
  [/used cloudflare to restrict access/i, 'cloudflare_block', true],
  [/^checking your browser\b/i, 'cloudflare_challenge', true],
  [/^security verification$/i, 'bot_challenge', true],
  [/^(bot|human|robot|connection|identity|browser|client) verification$/i, 'bot_challenge', true],
  [/^verifying (your )?(request|connection|browser|identity|you are human)/i, 'bot_challenge', true],
  [/^security check(point)?$/i, 'bot_challenge', true],
  [/security checkpoint/i, 'bot_challenge', true],
  [/^(please )?(verify|confirm) (you are|you're|that you are) (a )?human/i, 'bot_challenge', true],
  [/^are you (a )?(human|robot)\??$/i, 'bot_challenge', true],
  [/^one moment,?\s*please\b/i, 'bot_challenge', true],
  [/^ddos.?guard\b/i, 'waf_challenge', true],
  [/^(incapsula|imperva|sucuri|perimeterx|datadome|akamai)\b/i, 'waf_challenge', true],
  [/^(captcha|recaptcha|hcaptcha)\b/i, 'bot_challenge', true],
  [/^country blocked\b/i, 'geo_block', true],
  [/^please (enable|turn on) (javascript|cookies)/i, 'js_required', true],

  // Access & HTTP error pages
  [/^access denied\b/i, 'access_denied', true],
  [/^access to this (page|website|site) has been (denied|blocked|restricted)/i, 'access_denied', true],
  [/^(?:http\s+)?(?:error\s+)?(401|403|404|410|429|500|502|503|504)(?:\s*[-|:]\s*.*|\s+(?:error|forbidden|not found|page not found|file not found|unauthori[sz]ed|access denied|too many requests|internal server error|bad gateway|service unavailable|gateway timeout|gone)\b.*)?$/i, 'http_error', true],
  [
    /^(forbidden|unauthori[sz]ed|not found|page not found|too many requests|service unavailable|internal server error|bad gateway|gateway timeout)$/i,
    'http_error',
    true,
  ],
  [/^error(\s*[-|:]\s*(401|403|404|500|502|503|504|page not found|forbidden|denied))?$/i, 'http_error', true],

  // Parked, suspended, maintenance, or placeholder titles
  [/^(this\s+)?(domain|website|site)(\s+name)?\s+(is\s+)?(for sale|parked|expired|suspended)\b/i, 'parked_domain', true],
  [/^domain\s+for\s+sale\b/i, 'parked_domain', true],
  [/^(buy|inquire about|purchase)\s+this\s+domain\b/i, 'parked_domain', true],
  [/^(this\s+)?(account|hosting|website|site)\s+(has been\s+|is\s+)?(suspended|expired)\b/i, 'suspended_site', true],
  [/\baccount\s+has\s+been\s+suspended\b/i, 'suspended_site', true],
  [/^(parkingcrew|sedoparking|sedo domain parking|godaddy(\.com)?|bodis|hugedomains|afternic|dan\.com|namecheap parking)\b/i, 'parked_provider', true],
  [/\b(parkingcrew|sedoparking)\b/i, 'parked_provider', true],
  [/^(website\s+|site\s+)?coming soon\b/i, 'placeholder_page', true],
  [/^(website\s+|site\s+)?under construction\b/i, 'placeholder_page', true],
  [/^index of\s*\//i, 'directory_listing', true],
  [/^(welcome to nginx!?|apache2?\s+(ubuntu|debian)\s+default page|iis windows server|default web site page|test page for the apache)/i, 'default_server_page', true],
  [/^(this\s+)?site\s+(is\s+)?(currently\s+|temporarily\s+)?(unavailable|offline|down|under maintenance|down for maintenance)\b/i, 'site_down', true],
  [/^(system\s+|scheduled\s+|site\s+)?maintenance$/i, 'site_down', true],
  [/^(we('| a)?re\s+|site is\s+)?(currently\s+)?(under|undergoing)\s+maintenance\b/i, 'site_down', true],

  // Generic / untitled / page-furniture titles (non-identifying)
  [/^(home|home\s*page|welcome|welcome to (our|the) (site|website)|main page|landing page|index)$/i, 'generic_title', false],
  [/^(untitled(\s+(document|page|site|website))?|new page|default|sample page|test(\s+page)?|demo)$/i, 'generic_title', false],
  [/^(my\s+(blog|site|website|wordpress)|just another wordpress site)$/i, 'generic_title', false],
  [
    /^(contact(\s+us|\s+me)?|about(\s+us|\s+me)?|login|log\s*in|sign\s*in|sign\s*up|register|my account|privacy(\s+policy|\s+notice)?|cookie(\s+policy|\s+notice)?|terms(\s+and\s+conditions|\s*&\s*conditions|\s+of\s+(use|service))?|sitemap|site\s+map|search|basket|cart|checkout|faqs?)$/i,
    'page_furniture',
    false,
  ],
];

/** @type {Array<[RegExp, string]>} */
const PARKED_HTML_PATTERNS = [
  [/parkingcrew\.net/i, 'parkingcrew'],
  [/sedoparking\.com/i, 'sedoparking'],
  [/bodis\.com/i, 'bodis'],
  [/img1\.wsimg\.com\/parking|godaddy\.com\/domainsearch|parked free,?\s*courtesy of\s+godaddy/i, 'godaddy_parking'],
  [/dan\.com\/buy-domain|afternic\.com|hugedomains\.com|domainmarket\.com/i, 'domain_marketplace'],
  [/parklogic\.com|domainsponsor\.com|above\.com\/lander/i, 'parking_network'],
  [/cgi-sys\/suspendedpage\.cgi|account has been suspended/i, 'account_suspended'],
  [/cgi-sys\/defaultwebpage\.cgi|default web site page|future home of something quite cool/i, 'hosting_default'],
  [/welcome to nginx!|apache2\s+(ubuntu|debian)\s+default page/i, 'default_server_page'],
  [/<title[^>]*>\s*index of\s*\//i, 'directory_listing'],
];

/** @type {Array<[RegExp, string, number]>} [pattern, reason, maxVisibleTextLen (0 = any)] */
const PARKED_TEXT_PATTERNS = [
  [/\bthis domain(\s+name)?\s+is\s+for\s+sale\b/i, 'domain_for_sale', 0],
  [/\bbuy\s+this\s+domain\b/i, 'domain_for_sale', 2500],
  [/\binquire\s+about\s+this\s+domain\b/i, 'domain_for_sale', 2500],
  [/\bmake\s+an\s+offer\s+on\s+this\s+domain\b/i, 'domain_for_sale', 2500],
  [/\bthis\s+domain\s+(has\s+expired|is\s+parked)\b/i, 'domain_parked', 0],
  [/\bparked\s+free,?\s*courtesy\s+of\b/i, 'domain_parked', 0],
  [/\bthis\s+(account|website|hosting)\s+has\s+been\s+suspended\b/i, 'account_suspended', 0],
  [/\b(website|site)\s+is\s+(currently\s+)?under\s+construction\b/i, 'under_construction', 1500],
  [/\bunder\s+construction\b/i, 'under_construction', 400],
  [/\b(our\s+new\s+)?(website|site)\s+is\s+coming\s+soon\b/i, 'coming_soon', 1500],
  [/\bcoming\s+soon\b/i, 'coming_soon', 300],
  [/\bif\s+you\s+are\s+the\s+(owner|administrator)\s+of\s+this\s+(website|domain|site)\b/i, 'hosting_placeholder', 1500],
];

/** @type {Set<string>} */
const HARD_BLOCK_REASONS = new Set(
  NAME_ARTEFACT_PATTERNS.filter(([, , isHardBlock]) => isHardBlock).map(([, reason]) => reason),
);

/**
 * Strip script/style blocks and HTML tags to inspect visible text.
 * @param {string} html
 * @returns {string}
 */
function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detect whether a scraped business or page name is a WAF/bot interstitial,
 * HTTP error title, domain-parking title, or non-identifying generic placeholder.
 *
 * @param {string | null | undefined} name
 * @returns {NameArtefactResult}
 */
export function classifyNameArtefact(name) {
  if (name === null || name === undefined) {
    return { isArtefact: false, reason: null };
  }
  const normalized = String(name).replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return { isArtefact: false, reason: null };
  }

  for (const [pattern, reason] of NAME_ARTEFACT_PATTERNS) {
    if (pattern.test(normalized)) {
      return { isArtefact: true, reason };
    }
  }

  // Raw URL used as a business name
  if (/^https?:\/\//i.test(normalized) || /^www\.[a-z0-9.-]+\.[a-z]{2,}/i.test(normalized)) {
    return { isArtefact: true, reason: 'url_as_name' };
  }

  // Purely numeric strings (e.g. "404" or IDs)
  if (/^\d+$/.test(normalized)) {
    return { isArtefact: true, reason: 'numeric_name' };
  }

  return { isArtefact: false, reason: null };
}

/**
 * Detect whether an HTML response and/or its `<title>` represents a parked domain,
 * suspended hosting account, default server page, or placeholder page.
 *
 * @param {string | null | undefined} [html='']
 * @param {string | null | undefined} [title='']
 * @returns {ParkedResult}
 */
export function isParkedOrPlaceholder(html = '', title = '') {
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  if (cleanTitle) {
    const titleCheck = classifyNameArtefact(cleanTitle);
    if (
      titleCheck.isArtefact &&
      (titleCheck.reason === 'parked_domain' ||
        titleCheck.reason === 'parked_provider' ||
        titleCheck.reason === 'suspended_site' ||
        titleCheck.reason === 'placeholder_page' ||
        titleCheck.reason === 'directory_listing' ||
        titleCheck.reason === 'default_server_page')
    ) {
      return { parked: true, reason: titleCheck.reason };
    }
  }

  const rawHtml = String(html || '');
  if (!rawHtml.trim()) {
    return { parked: false, reason: null };
  }

  // Extract <title> from HTML if caller did not pass one separately
  if (!cleanTitle) {
    const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
      const extracted = titleMatch[1].replace(/\s+/g, ' ').trim();
      const extractedCheck = classifyNameArtefact(extracted);
      if (
        extractedCheck.isArtefact &&
        (extractedCheck.reason === 'parked_domain' ||
          extractedCheck.reason === 'parked_provider' ||
          extractedCheck.reason === 'suspended_site' ||
          extractedCheck.reason === 'placeholder_page' ||
          extractedCheck.reason === 'directory_listing' ||
          extractedCheck.reason === 'default_server_page')
      ) {
        return { parked: true, reason: extractedCheck.reason };
      }
    }
  }

  for (const [pattern, reason] of PARKED_HTML_PATTERNS) {
    if (pattern.test(rawHtml)) {
      return { parked: true, reason };
    }
  }

  const visibleText = stripHtmlToText(rawHtml);
  for (const [pattern, reason, maxLen] of PARKED_TEXT_PATTERNS) {
    if (maxLen > 0 && visibleText.length > maxLen) continue;
    if (pattern.test(visibleText)) {
      return { parked: true, reason };
    }
  }

  return { parked: false, reason: null };
}

/**
 * Safely unpack an enrichment object from a hydrated or raw place record.
 * @param {Record<string, any> | null | undefined} record
 * @returns {Record<string, any>}
 */
function unpackEnrichment(record) {
  if (!record || typeof record !== 'object') return {};
  if (record.enrichment && typeof record.enrichment === 'object') {
    return record.enrichment;
  }
  if (typeof record.enrichment_json === 'string' && record.enrichment_json.trim()) {
    try {
      const parsed = JSON.parse(record.enrichment_json);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // ignore malformed JSON
    }
  }
  return record;
}

/**
 * Normalize an array of strings or `{ email | phone | value }` objects into clean strings.
 * @param {any} items
 * @param {string} [objectKey]
 * @returns {string[]}
 */
function extractStringList(items, objectKey) {
  if (!items) return [];
  const list = Array.isArray(items) ? items : [items];
  const out = [];
  for (const entry of list) {
    if (typeof entry === 'string') {
      const s = entry.trim();
      if (s) out.push(s);
    } else if (entry && typeof entry === 'object') {
      const candidate = (objectKey && entry[objectKey]) || entry.value || entry.url || '';
      const s = String(candidate).trim();
      if (s) out.push(s);
    }
  }
  return uniqStrings(out);
}

/**
 * Extract whether a record has Instagram, emails, phones, or other socials.
 * @param {Record<string, any>} record
 */
function inspectRecordChannels(record) {
  const enr = unpackEnrichment(record);
  const socials = enr.socials && typeof enr.socials === 'object' ? enr.socials : {};

  const igValues = [
    enr.instagram_handle,
    enr.instagram_url,
    record.instagram_handle,
    record.instagram_url,
    ...extractStringList(socials.instagram),
  ].filter((v) => typeof v === 'string' && v.trim() !== '');

  const emails = uniqStrings([
    ...extractStringList(enr.emails, 'email'),
    ...extractStringList(record.emails, 'email'),
    ...(record.primary_email ? [String(record.primary_email)] : []),
  ]);

  const phones = uniqStrings([
    ...extractStringList(enr.phones, 'phone'),
    ...extractStringList(record.phones, 'phone'),
    ...(record.primary_phone ? [String(record.primary_phone)] : []),
  ]);

  let otherSocialCount = 0;
  for (const [key, val] of Object.entries(socials)) {
    if (key === 'instagram') continue;
    if (extractStringList(val).length > 0) otherSocialCount++;
  }
  for (const flatKey of ['facebook', 'tiktok', 'linkedin', 'x_twitter', 'youtube']) {
    if (typeof record[flatKey] === 'string' && record[flatKey].trim()) {
      otherSocialCount++;
    }
  }

  const existingQualityFlags = extractStringList(enr.quality_flags);

  return {
    enr,
    hasInstagram: igValues.length > 0,
    hasEmail: emails.length > 0,
    hasPhone: phones.length > 0,
    hasOtherSocial: otherSocialCount > 0,
    existingQualityFlags,
  };
}

/**
 * Score a business/place record from 0 to 100 based on name cleanliness,
 * website availability, reachable contact/social channels, location metadata,
 * and absence of anti-bot or parked-domain artefacts.
 *
 * @param {Record<string, any> | null | undefined} record
 * @returns {QualityAssessment}
 */
export function assessRecordQuality(record) {
  if (!record || typeof record !== 'object') {
    return { score: 0, flags: ['invalid_record'], publishable: false };
  }

  /** @type {string[]} */
  const flags = [];
  let score = 0;

  // 1. Name quality (25 pts)
  const rawName = typeof record.name === 'string' ? record.name.replace(/\s+/g, ' ').trim() : '';
  let hasCleanName = false;
  let hasHardArtefact = false;
  if (!rawName) {
    flags.push('missing_name');
  } else {
    const artefact = classifyNameArtefact(rawName);
    if (artefact.isArtefact) {
      flags.push('name_artefact');
      if (artefact.reason) flags.push(`name_artefact:${artefact.reason}`);
      if (artefact.reason && HARD_BLOCK_REASONS.has(artefact.reason)) {
        hasHardArtefact = true;
      }
    } else {
      hasCleanName = true;
      score += 25;
    }
  }

  // 2. Website (20 pts)
  const validWebsite = Boolean(normalizeUrl(record.website));
  if (validWebsite) {
    score += 20;
  } else {
    flags.push('missing_website');
  }

  // 3. Direct contact / social channels (up to 40 pts)
  const { enr, hasInstagram, hasEmail, hasPhone, hasOtherSocial, existingQualityFlags } =
    inspectRecordChannels(record);
  let contactPts = 0;
  if (hasInstagram) contactPts += 15;
  if (hasEmail) contactPts += 15;
  if (hasPhone) contactPts += 10;
  if (hasOtherSocial && contactPts < 40) contactPts = Math.min(40, contactPts + 5);
  score += contactPts;

  const hasAnyContact = hasInstagram || hasEmail || hasPhone || hasOtherSocial;
  if (!hasAnyContact) {
    flags.push('no_contact_channel');
  }

  // 4. Location & identity metadata (up to 15 pts)
  const hasLocationText = Boolean(
    (typeof record.address === 'string' && record.address.trim()) ||
      (typeof record.city === 'string' && record.city.trim()) ||
      (typeof record.postcode === 'string' && record.postcode.trim()),
  );
  if (hasLocationText) score += 8;

  const hasCoords =
    record.lat !== null &&
    record.lat !== undefined &&
    record.lat !== '' &&
    record.lon !== null &&
    record.lon !== undefined &&
    record.lon !== '' &&
    Number.isFinite(Number(record.lat)) &&
    Number.isFinite(Number(record.lon));
  if (hasCoords) score += 4;

  const hasContext = Boolean(
    (typeof record.category === 'string' && record.category.trim()) ||
      (typeof enr.description === 'string' && enr.description.trim()),
  );
  if (hasContext) score += 3;

  // 5. Status & artefact penalties
  const status = typeof record.status === 'string' ? record.status.toLowerCase().trim() : '';
  const isBlocked = status === 'blocked';
  const isFailed = status === 'failed';
  const isParked = existingQualityFlags.some((f) =>
    /^(parked|parked_domain|parked_site|placeholder|suspended)/i.test(f),
  );

  if (isBlocked) {
    flags.push('fetch_blocked');
    score -= 40;
  } else if (isFailed) {
    flags.push('fetch_failed');
    score -= 25;
  }

  if (isParked) {
    flags.push('parked_site');
    score -= 40;
  }

  if (hasHardArtefact) {
    score -= 25;
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const uniqueFlags = uniqStrings(flags);

  const publishable =
    hasCleanName &&
    !isBlocked &&
    !isParked &&
    !hasHardArtefact &&
    finalScore >= 40 &&
    (validWebsite || hasAnyContact);

  return {
    score: finalScore,
    flags: uniqueFlags,
    publishable,
  };
}
