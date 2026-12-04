import { extractLinks, extractMeta, htmlToText } from './html.js';
import { extractSocials, extractInstagramHandle, normalizeSocialUrl } from './socials.js';
import { extractEmails, extractPhones } from './contacts.js';
import { extractStructured } from './structured.js';
import { discoverSitemapUrls, rankCandidateSubpages } from './sitemap.js';
import { assessRecordQuality, classifyNameArtefact, isParkedOrPlaceholder } from '../hygiene/quality.js';
import { hostOf, normalizeUrl, nowIso, registrableHost, uniqStrings } from './util.js';

/**
 * Extract pre-existing contact hints stored on OSM/CSV seed records (`osm_contacts` or `raw`).
 * @param {Record<string, any> | null | undefined} place
 * @returns {{ emails: string[], phones: string[], socialUrls: string[] }}
 */
export function extractSeedContactHints(place) {
  const emails = [];
  const phones = [];
  const socialUrls = [];
  if (!place || typeof place !== 'object') return { emails, phones, socialUrls };

  const raw = place.raw && typeof place.raw === 'object' ? place.raw : {};
  const hints = place.osm_contacts && typeof place.osm_contacts === 'object' ? place.osm_contacts : {};

  for (const val of [hints.email, raw['contact:email'], raw.email]) {
    if (typeof val === 'string' && val.includes('@')) emails.push(val.trim());
  }
  for (const val of [hints.phone, raw['contact:phone'], raw.phone, raw['contact:mobile'], raw.mobile]) {
    if (typeof val === 'string' && val.trim()) phones.push(val.trim());
  }
  for (const val of [
    hints.instagram,
    raw['contact:instagram'],
    raw.instagram,
    hints.facebook,
    raw['contact:facebook'],
    raw.facebook,
    raw['contact:twitter'],
    raw['contact:tiktok'],
    raw['contact:youtube'],
    raw['contact:linkedin'],
  ]) {
    if (typeof val !== 'string' || !val.trim()) continue;
    const trimmed = val.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      socialUrls.push(trimmed);
    } else if (trimmed.startsWith('@') || /^[a-zA-Z0-9._]{1,30}$/.test(trimmed)) {
      const ig = extractInstagramHandle(trimmed);
      if (ig) socialUrls.push(ig.url);
    }
  }

  return {
    emails: uniqStrings(emails),
    phones: uniqStrings(phones),
    socialUrls: uniqStrings(socialUrls),
  };
}

/**
 * Build a minimal enrichment payload solely from seed hints (useful when a place has no website
 * or before crawling, e.g. an OSM shelter tagged directly with `contact:instagram` / `contact:email`).
 * @param {Record<string, any>} place
 * @returns {Record<string, any> | null}
 */
export function buildSeedEnrichment(place) {
  const hints = extractSeedContactHints(place);
  if (!hints.emails.length && !hints.phones.length && !hints.socialUrls.length) return null;

  const socials = extractSocials('', '', hints.socialUrls);
  const igPrimary = socials.instagram[0] || null;
  const socialMap = buildSocialMap(socials);

  return {
    instagram_handle: igPrimary ? igPrimary.handle : null,
    instagram_url: igPrimary ? igPrimary.url : null,
    instagram_handles: socials.instagram.map((x) => x.handle),
    socials: socialMap,
    emails: hints.emails,
    phones: hints.phones,
    description: null,
    pages_crawled: 0,
    provenance: {
      seed_only: true,
      crawled_urls: [],
      enriched_at: nowIso(),
    },
    quality_flags: [],
    quality_score: 0,
  };
}

/**
 * Normalize extractSocials output into the compact map expected by store & exporter.
 * @param {ReturnType<typeof extractSocials>} socials
 * @returns {Record<string, string[]>}
 */
function buildSocialMap(socials) {
  return {
    instagram: (socials.instagram || []).map((x) => x.url),
    facebook: uniqStrings(socials.facebook || []),
    linkedin: uniqStrings(socials.linkedin || []),
    x: uniqStrings(socials.x || []),
    tiktok: (socials.tiktok || []).map((x) => x.url),
    youtube: uniqStrings(socials.youtube || []),
    threads: (socials.threads || []).map((x) => x.url),
    whatsapp: uniqStrings(socials.whatsapp || []),
  };
}

/**
 * Merge social results across multiple pages while preserving primary-page ranking.
 * @param {Array<ReturnType<typeof extractSocials>>} list
 */
function mergeSocialResults(list) {
  const igSeen = new Set();
  const instagram = [];
  const tiktokSeen = new Set();
  const tiktok = [];
  const threadsSeen = new Set();
  const threads = [];
  const facebook = [];
  const linkedin = [];
  const x = [];
  const youtube = [];
  const whatsapp = [];
  const all = [];
  const allSeen = new Set();

  for (const item of list) {
    if (!item) continue;
    for (const ig of item.instagram || []) {
      const k = ig.handle.toLowerCase();
      if (!igSeen.has(k)) {
        igSeen.add(k);
        instagram.push(ig);
      }
    }
    for (const tk of item.tiktok || []) {
      const k = tk.handle.toLowerCase();
      if (!tiktokSeen.has(k)) {
        tiktokSeen.add(k);
        tiktok.push(tk);
      }
    }
    for (const th of item.threads || []) {
      const k = th.handle.toLowerCase();
      if (!threadsSeen.has(k)) {
        threadsSeen.add(k);
        threads.push(th);
      }
    }
    facebook.push(...(item.facebook || []));
    linkedin.push(...(item.linkedin || []));
    x.push(...(item.x || []));
    youtube.push(...(item.youtube || []));
    whatsapp.push(...(item.whatsapp || []));
    for (const entry of item.all || []) {
      const k = `${entry.platform}:${entry.url.toLowerCase()}`;
      if (!allSeen.has(k)) {
        allSeen.add(k);
        all.push(entry);
      }
    }
  }

  return {
    instagram,
    facebook: uniqStrings(facebook),
    linkedin: uniqStrings(linkedin),
    x: uniqStrings(x),
    tiktok,
    youtube: uniqStrings(youtube),
    threads,
    whatsapp: uniqStrings(whatsapp),
    all,
  };
}

/**
 * Crawl a single website (homepage + top contact/about/impressum subpages) and extract
 * structured identity, Instagram handle, all social links, emails, phones, address, and provenance.
 *
 * @param {string} rawUrl
 * @param {{
 *   fetcher: import('./fetcher.js').Fetcher,
 *   maxSubpages?: number,
 *   useSitemap?: boolean,
 *   defaultCountry?: string,
 *   seedPlace?: Record<string, any> | null,
 *   fresh?: boolean,
 *   log?: (msg: string) => void,
 * }} options
 * @returns {Promise<{
 *   status: 'enriched' | 'blocked' | 'failed',
 *   url: string,
 *   finalUrl: string | null,
 *   name: string | null,
 *   description: string | null,
 *   address: string | null,
 *   city: string | null,
 *   region: string | null,
 *   postcode: string | null,
 *   country: string | null,
 *   enrichment: Record<string, any>,
 *   error: string | null,
 * }>}
 */
export async function enrichSite(rawUrl, options) {
  const {
    fetcher,
    maxSubpages = 4,
    useSitemap = true,
    defaultCountry = '',
    seedPlace = null,
    fresh = false,
    log = () => {},
  } = options || {};

  const startUrl = normalizeUrl(rawUrl);
  if (!startUrl) {
    return {
      status: 'failed',
      url: String(rawUrl || ''),
      finalUrl: null,
      name: seedPlace?.name || null,
      description: null,
      address: null,
      city: null,
      region: null,
      postcode: null,
      country: null,
      enrichment: buildSeedEnrichment(seedPlace) || {},
      error: 'Invalid website URL',
    };
  }

  const homeRes = await fetcher.fetch(startUrl, { fresh });
  if (homeRes.blocked || homeRes.tier === 'robots') {
    const seedEnrichment = buildSeedEnrichment(seedPlace) || {
      instagram_handle: null,
      instagram_url: null,
      instagram_handles: [],
      socials: {},
      emails: [],
      phones: [],
      description: null,
      pages_crawled: 0,
      provenance: { crawled_urls: [], tiers: [homeRes.tier], enriched_at: nowIso() },
      quality_flags: [homeRes.tier === 'robots' ? 'robots_disallowed' : 'blocked'],
      quality_score: 0,
    };
    return {
      status: 'blocked',
      url: startUrl,
      finalUrl: homeRes.finalUrl || startUrl,
      name: seedPlace?.name || null,
      description: null,
      address: null,
      city: null,
      region: null,
      postcode: null,
      country: null,
      enrichment: seedEnrichment,
      error: homeRes.blockReason || homeRes.error || (homeRes.tier === 'robots' ? 'Disallowed by robots.txt' : 'Blocked by host'),
    };
  }

  if (!homeRes.ok || !homeRes.html) {
    return {
      status: 'failed',
      url: startUrl,
      finalUrl: homeRes.finalUrl || startUrl,
      name: seedPlace?.name || null,
      description: null,
      address: null,
      city: null,
      region: null,
      postcode: null,
      country: null,
      enrichment: buildSeedEnrichment(seedPlace) || {
        instagram_handle: null,
        instagram_url: null,
        instagram_handles: [],
        socials: {},
        emails: [],
        phones: [],
        description: null,
        pages_crawled: 0,
        provenance: { crawled_urls: [], tiers: [homeRes.tier], enriched_at: nowIso() },
        quality_flags: ['fetch_failed'],
        quality_score: 0,
      },
      error: homeRes.error || `HTTP ${homeRes.status || 0}`,
    };
  }

  const finalHomeUrl = homeRes.finalUrl || startUrl;
  const origin = new URL(finalHomeUrl).origin;
  const siteHost = registrableHost(finalHomeUrl) || hostOf(finalHomeUrl);
  const countryHint = defaultCountry || seedPlace?.country || '';

  const pages = [
    {
      url: finalHomeUrl,
      html: homeRes.html,
      tier: homeRes.tier,
      fetchedAt: homeRes.fetchedAt,
    },
  ];

  // Collect candidate subpage URLs from homepage links + sitemap.
  const homeLinks = extractLinks(homeRes.html, finalHomeUrl);
  const candidatePool = homeLinks
    .map((l) => l.href)
    .filter((href) => /^https?:\/\//i.test(href));

  if (useSitemap && maxSubpages > 0) {
    try {
      let robotsSitemaps = [];
      const robots = fetcher.robots || fetcher.robotsCache;
      if (robots && typeof robots.check === 'function') {
        const rb = await robots.check(finalHomeUrl);
        if (rb && Array.isArray(rb.sitemaps)) robotsSitemaps = rb.sitemaps;
      }
      const smUrls = await discoverSitemapUrls(origin, fetcher, {
        maxUrls: 1500,
        maxIndexes: 2,
        robotsSitemaps,
      });
      candidatePool.push(...smUrls);
    } catch (err) {
      log(`sitemap discovery skipped for ${origin}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const subpageUrls =
    maxSubpages > 0
      ? rankCandidateSubpages(candidatePool, origin, { maxPages: maxSubpages }).filter(
          (u) => u.replace(/\/+$/, '') !== finalHomeUrl.replace(/\/+$/, ''),
        )
      : [];

  for (const subUrl of subpageUrls) {
    try {
      const subRes = await fetcher.fetch(subUrl, { fresh });
      if (subRes.ok && !subRes.blocked && subRes.html) {
        pages.push({
          url: subRes.finalUrl || subUrl,
          html: subRes.html,
          tier: subRes.tier,
          fetchedAt: subRes.fetchedAt,
        });
      }
    } catch (err) {
      log(`subpage fetch error for ${subUrl}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Extract & merge data across all fetched pages (homepage first, then contact/impressum/about).
  const homeMeta = extractMeta(pages[0].html);
  const parkedCheck = isParkedOrPlaceholder(pages[0].html, homeMeta.title || '');

  /** @type {Array<ReturnType<typeof extractSocials>>} */
  const socialResults = [];
  /** @type {Map<string, { email: string, kind: string, sameDomain: boolean, score: number, sourceUrl: string }>} */
  const emailMap = new Map();
  /** @type {Map<string, { raw: string, normalized: string, source: string, country: string | null, sourceUrl: string }>} */
  const phoneMap = new Map();

  let bestName = null;
  let bestDescription = null;
  let bestAddress = null;
  const schemaTypes = [];
  const openingHours = [];

  for (const page of pages) {
    const text = htmlToText(page.html);
    const meta = extractMeta(page.html);
    const structured = extractStructured(page.html, page.url);

    if (structured.types?.length) schemaTypes.push(...structured.types);
    if (structured.openingHours?.length) openingHours.push(...structured.openingHours);

    if (!bestName) {
      const candidates = [structured.name, meta.ogSiteName, meta.ogTitle, meta.title];
      for (const c of candidates) {
        if (!c) continue;
        const cleaned = c.split(/\s+[|–—·]\s+/)[0].trim();
        if (cleaned && !classifyNameArtefact(cleaned).isArtefact) {
          bestName = cleaned;
          break;
        }
      }
    }

    if (!bestDescription) {
      bestDescription = structured.description || meta.ogDescription || meta.description || null;
    }

    if (!bestAddress && structured.address && (structured.address.formatted || structured.address.street || structured.address.city)) {
      bestAddress = structured.address;
    }

    // Social profiles from page HTML + JSON-LD sameAs.
    const pageSocials = extractSocials(page.html, page.url, structured.sameAs || []);
    socialResults.push(pageSocials);

    // Emails from page HTML/text + JSON-LD emails.
    const pageEmails = extractEmails(page.html, text, siteHost);
    for (const sEmail of structured.emails || []) {
      const normalized = String(sEmail).trim().toLowerCase();
      if (normalized && !pageEmails.some((e) => e.email === normalized)) {
        pageEmails.push({
          email: normalized,
          kind: 'role',
          sameDomain: siteHost ? normalized.endsWith(`@${siteHost}`) : false,
          score: 85,
        });
      }
    }
    for (const e of pageEmails) {
      const prev = emailMap.get(e.email);
      if (!prev || e.score > prev.score) {
        emailMap.set(e.email, { ...e, sourceUrl: page.url });
      }
    }

    // Phones from page HTML/text + JSON-LD phones.
    const pagePhones = extractPhones(page.html, text, countryHint);
    for (const sPhone of structured.phones || []) {
      const parsed = extractPhones('', String(sPhone), countryHint);
      for (const p of parsed) {
        if (!pagePhones.some((x) => x.normalized === p.normalized)) {
          pagePhones.push({ ...p, source: 'tel' });
        }
      }
    }
    for (const p of pagePhones) {
      const key = p.normalized.replace(/[^\d+]/g, '');
      const prev = phoneMap.get(key);
      if (!prev || (p.source === 'tel' && prev.source !== 'tel')) {
        phoneMap.set(key, { ...p, sourceUrl: page.url });
      }
    }
  }

  // Fold in OSM/CSV seed contact hints as supplemental fallback without overriding crawled primaries.
  const seedHints = extractSeedContactHints(seedPlace);
  if (seedHints.socialUrls.length) {
    socialResults.push(extractSocials('', finalHomeUrl, seedHints.socialUrls));
  }
  for (const seedEmail of seedHints.emails) {
    const clean = seedEmail.toLowerCase();
    if (!emailMap.has(clean)) {
      emailMap.set(clean, {
        email: clean,
        kind: 'role',
        sameDomain: siteHost ? clean.endsWith(`@${siteHost}`) : false,
        score: 50,
        sourceUrl: 'seed',
      });
    }
  }
  for (const seedPhone of seedHints.phones) {
    const parsed = extractPhones('', seedPhone, countryHint);
    const chosen = parsed[0] || { raw: seedPhone, normalized: seedPhone, source: 'text', country: countryHint || null };
    const key = chosen.normalized.replace(/[^\d+]/g, '');
    if (key && !phoneMap.has(key)) {
      phoneMap.set(key, { ...chosen, sourceUrl: 'seed' });
    }
  }

  const mergedSocials = mergeSocialResults(socialResults);
  const rankedEmails = [...emailMap.values()].sort((a, b) => b.score - a.score);
  const rankedPhones = [...phoneMap.values()].sort((a, b) => {
    if (a.source === 'tel' && b.source !== 'tel') return -1;
    if (b.source === 'tel' && a.source !== 'tel') return 1;
    return 0;
  });

  const igPrimary = mergedSocials.instagram[0] || null;
  const socialMap = buildSocialMap(mergedSocials);
  const emailList = rankedEmails.map((e) => e.email);
  const phoneList = rankedPhones.map((p) => p.normalized);

  const qualityFlags = [];
  if (parkedCheck.parked) qualityFlags.push(`parked:${parkedCheck.reason || 'placeholder'}`);

  const resolvedName = seedPlace?.name || bestName || null;
  const enrichmentDraft = {
    instagram_handle: igPrimary ? igPrimary.handle : null,
    instagram_url: igPrimary ? igPrimary.url : null,
    instagram_handles: mergedSocials.instagram.map((x) => x.handle),
    socials: socialMap,
    emails: emailList,
    email_details: rankedEmails.map(({ email, kind, sameDomain, sourceUrl }) => ({
      email,
      kind,
      sameDomain,
      sourceUrl,
    })),
    phones: phoneList,
    description: bestDescription,
    schema_types: uniqStrings(schemaTypes),
    opening_hours: uniqStrings(openingHours),
    pages_crawled: pages.length,
    provenance: {
      crawled_urls: pages.map((p) => p.url),
      tiers: uniqStrings(pages.map((p) => p.tier)),
      enriched_at: nowIso(),
    },
    quality_flags: qualityFlags,
    quality_score: 0,
  };

  const quality = assessRecordQuality({
    name: resolvedName,
    website: finalHomeUrl,
    status: 'enriched',
    address: seedPlace?.address || bestAddress?.formatted || bestAddress?.street || null,
    city: seedPlace?.city || bestAddress?.city || null,
    enrichment: enrichmentDraft,
  });

  enrichmentDraft.quality_flags = uniqStrings([...qualityFlags, ...quality.flags]);
  enrichmentDraft.quality_score = quality.score;

  return {
    status: 'enriched',
    url: startUrl,
    finalUrl: finalHomeUrl,
    name: resolvedName,
    description: bestDescription,
    address: bestAddress?.formatted || bestAddress?.street || null,
    city: bestAddress?.city || null,
    region: bestAddress?.region || null,
    postcode: bestAddress?.postcode || null,
    country: bestAddress?.country || null,
    enrichment: enrichmentDraft,
    error: null,
  };
}
