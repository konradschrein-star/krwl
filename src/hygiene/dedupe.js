import { haversineKm, registrableHost, safeJsonParse, uniqStrings } from '../core/util.js';
import { classifyNameArtefact } from './quality.js';

/**
 * @typedef {Object} DedupeGroup
 * @property {string} primaryId
 * @property {string[]} mergedIds
 * @property {string} reason
 *
 * @typedef {Object} DedupeResult
 * @property {Array<Record<string, any>>} unique
 * @property {number} mergedCount
 * @property {DedupeGroup[]} groups
 */

/**
 * Shared social, link-in-bio, directory, and hosted website-builder domains.
 * Two organizations sharing one of these hosts must NOT be merged by host alone.
 */
export const SHARED_PLATFORM_HOSTS = new Set([
  'facebook.com',
  'fb.com',
  'instagram.com',
  'linktr.ee',
  'wixsite.com',
  'wordpress.com',
  'blogspot.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'youtube.com',
  'youtu.be',
  'linkedin.com',
  'pinterest.com',
  'threads.net',
  'bsky.app',
  't.me',
  'wa.me',
  'whatsapp.com',
  'yelp.com',
  'tripadvisor.com',
  'google.com',
  'goo.gl',
  'bit.ly',
  'tinyurl.com',
  'carrd.co',
  'squarespace.com',
  'weebly.com',
  'jimdo.com',
  'jimdofree.com',
  'webnode.com',
  'github.io',
  'netlify.app',
  'vercel.app',
  'shopify.com',
  'myshopify.com',
  'etsy.com',
  'ebay.com',
  'amazon.com',
  'patreon.com',
  'gofundme.com',
  'justgiving.com',
  'eventbrite.com',
  'meetup.com',
  'substack.com',
  'medium.com',
  'tumblr.com',
  'beacons.ai',
  'bio.link',
  'taplink.cc',
  'campsite.bio',
]);

/**
 * Legal entity suffixes stripped during organization-name normalization.
 */
const LEGAL_SUFFIX_TOKENS = new Set([
  'ltd',
  'limited',
  'llp',
  'inc',
  'incorporated',
  'llc',
  'gmbh',
  'ug',
  'ev',
  'ag',
  'plc',
  'cic',
  'charity',
  'corp',
  'corporation',
  'sarl',
  'pty',
  'haftungsbeschrankt',
]);

/** @type {Record<string, number>} */
const STATUS_RANK = {
  enriched: 5,
  pending: 4,
  blocked: 3,
  failed: 2,
  no_website: 1,
};

/**
 * Normalize an organization name for deterministic deduplication:
 * lowercases, strips diacritics, folds `ß` and `&`, drops common legal suffixes
 * (`ltd`, `limited`, `llp`, `inc`, `llc`, `gmbh`, `ug`, `e.v.`, `ev`, `ag`,
 * `plc`, `cic`, `charity`, etc.), punctuation, and redundant whitespace.
 *
 * @param {string | null | undefined} name
 * @returns {string}
 */
export function normalizeOrgName(name) {
  if (name === null || name === undefined) return '';
  let s = String(name)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/&/g, ' and ');

  // Collapse dotted abbreviations before punctuation removal so `e.v.` -> `ev`.
  s = s
    .replace(/\be\.\s*v\.?(?=\s|$|[^a-z0-9])/g, ' ev ')
    .replace(/\bg\.\s*m\.\s*b\.\s*h\.?(?=\s|$|[^a-z0-9])/g, ' gmbh ')
    .replace(/\bl\.\s*l\.\s*c\.?(?=\s|$|[^a-z0-9])/g, ' llc ')
    .replace(/\bl\.\s*l\.\s*p\.?(?=\s|$|[^a-z0-9])/g, ' llp ')
    .replace(/\bl\.\s*t\.\s*d\.?(?=\s|$|[^a-z0-9])/g, ' ltd ')
    .replace(/\bc\.\s*i\.\s*c\.?(?=\s|$|[^a-z0-9])/g, ' cic ')
    .replace(/\bp\.\s*l\.\s*c\.?(?=\s|$|[^a-z0-9])/g, ' plc ')
    .replace(/\bs\.\s*a\.\s*r\.\s*l\.?(?=\s|$|[^a-z0-9])/g, ' sarl ')
    .replace(/\bco\.\s*kg\b/g, ' co kg ');

  // Remove punctuation and collapse whitespace.
  s = s.replace(/[^a-z0-9]+/g, ' ').trim();
  if (!s) return '';

  // Remove compound German partnership suffix before per-token stripping.
  s = s.replace(/\b(?:gmbh|ug)\s+and\s+co\s+kg\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';

  const tokens = s.split(' ').filter(Boolean);
  const filtered = tokens.filter((tok) => !LEGAL_SUFFIX_TOKENS.has(tok));
  return (filtered.length > 0 ? filtered : tokens).join(' ');
}

/**
 * Normalize a phone string to a canonical digit key for deduplication.
 * Returns empty string if fewer than 7 digits remain.
 *
 * @param {string | null | undefined} phone
 * @returns {string}
 */
function normalizePhoneKey(phone) {
  if (phone === null || phone === undefined) return '';
  let digits = String(phone).replace(/[^\d]/g, '');
  if (digits.startsWith('00') && digits.length > 10) {
    digits = digits.slice(2);
  }
  return digits.length >= 7 ? digits : '';
}

/**
 * Normalize a postcode for exact comparison.
 * @param {string | null | undefined} postcode
 * @returns {string}
 */
function normalizePostcode(postcode) {
  if (postcode === null || postcode === undefined) return '';
  return String(postcode).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Safely unpack a place's enrichment object whether hydrated or JSON-encoded.
 * @param {Record<string, any>} place
 * @returns {Record<string, any>}
 */
function getEnrichment(place) {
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
 * Extract string items from a string, array of strings, or array of objects.
 * @param {any} value
 * @param {string} [propName]
 * @returns {string[]}
 */
function toStringList(value, propName) {
  if (!value) return [];
  const items = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) out.push(s);
    } else if (item && typeof item === 'object') {
      const v = (propName && item[propName]) || item.value || item.url || '';
      const s = String(v).trim();
      if (s) out.push(s);
    }
  }
  return uniqStrings(out);
}

/**
 * Normalize an Instagram handle (without leading `@`).
 * @param {string | null | undefined} raw
 * @returns {string}
 */
function cleanInstagramHandle(raw) {
  if (!raw) return '';
  return String(raw).trim().replace(/^@+/, '').replace(/\/+$/, '');
}

/**
 * Extract the primary phone string from a place record.
 * @param {Record<string, any>} place
 * @returns {string}
 */
function getPrimaryPhone(place) {
  const enr = getEnrichment(place);
  const phones = [
    ...toStringList(enr.phones, 'phone'),
    ...toStringList(place.phones, 'phone'),
    ...toStringList(place.phone, 'phone'),
    ...toStringList(place.primary_phone, 'phone'),
  ];
  for (const p of phones) {
    if (normalizePhoneKey(p)) return p;
  }
  return '';
}

/**
 * Extract non-shared registrable host for clustering, or empty string.
 * @param {Record<string, any>} place
 * @returns {string}
 */
function getClusterableHost(place) {
  const host = registrableHost(place.host || place.website || '');
  if (!host || SHARED_PLATFORM_HOSTS.has(host)) return '';
  return host;
}

/**
 * Check whether a place has finite latitude and longitude.
 * @param {Record<string, any>} place
 * @returns {boolean}
 */
function hasValidCoords(place) {
  return (
    place.lat !== null &&
    place.lat !== undefined &&
    place.lat !== '' &&
    place.lon !== null &&
    place.lon !== undefined &&
    place.lon !== '' &&
    Number.isFinite(Number(place.lat)) &&
    Number.isFinite(Number(place.lon))
  );
}

/**
 * Score a record's richness for deterministic primary selection within a cluster.
 * @param {Record<string, any>} place
 * @returns {number}
 */
function richnessScore(place) {
  const enr = getEnrichment(place);
  let score = 0;

  score += (STATUS_RANK[String(place.status || '')] || 0) * 12;

  const name = typeof place.name === 'string' ? place.name.trim() : '';
  if (name) {
    score += classifyNameArtefact(name).isArtefact ? 1 : 20;
  }
  if (place.website) score += 15;
  if (enr.instagram_handle) score += 8;
  if (enr.instagram_url) score += 4;

  const emails = toStringList(enr.emails, 'email');
  const phones = toStringList(enr.phones, 'phone');
  score += Math.min(15, emails.length * 5);
  score += Math.min(10, phones.length * 5);

  if (enr.socials && typeof enr.socials === 'object') {
    const socialCount = Object.values(enr.socials).filter((v) => toStringList(v).length > 0).length;
    score += Math.min(10, socialCount * 2);
  }

  if (place.address) score += 4;
  if (place.city) score += 3;
  if (place.postcode) score += 3;
  if (place.country) score += 2;
  if (hasValidCoords(place)) score += 6;
  if (place.category) score += 2;
  if (enr.description) score += 3;

  return score;
}

/**
 * Pick the cleanest non-empty text field across a cluster, preferring the primary.
 * @param {Array<Record<string, any>>} members
 * @param {string} field
 * @returns {string | null}
 */
function pickScalar(members, field) {
  for (const m of members) {
    const v = m[field];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/**
 * Pick the best business name across a cluster: first non-artefact name,
 * falling back to first non-empty name.
 * @param {Array<Record<string, any>>} members
 * @returns {string | null}
 */
function pickBestName(members) {
  for (const m of members) {
    const v = typeof m.name === 'string' ? m.name.trim() : '';
    if (v && !classifyNameArtefact(v).isArtefact) return v;
  }
  return pickScalar(members, 'name');
}

/**
 * Deduplicate phones by canonical digit key while preserving first-seen formatting.
 * @param {string[]} phones
 * @returns {string[]}
 */
function uniqPhones(phones) {
  const seen = new Set();
  const out = [];
  for (const p of phones) {
    const s = String(p || '').trim();
    if (!s) continue;
    const key = normalizePhoneKey(s) || s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/**
 * Merge enrichment payloads from an ordered cluster (primary first).
 * @param {Array<Record<string, any>>} members
 * @returns {Record<string, any> | null}
 */
function mergeEnrichments(members) {
  const enrichments = members
    .map((m) => getEnrichment(m))
    .filter((e) => e && Object.keys(e).length > 0);
  if (enrichments.length === 0) return null;

  /** @type {string[]} */
  const emails = [];
  /** @type {string[]} */
  const phones = [];
  /** @type {string[]} */
  const igHandles = [];
  /** @type {string[]} */
  const igUrls = [];
  /** @type {string[]} */
  const qualityFlags = [];
  /** @type {Record<string, { values: string[], sawArray: boolean }>} */
  const socialsMap = {};

  let bestDescription = null;
  let maxPagesCrawled = 0;
  let hasPagesCrawled = false;
  /** @type {any[]} */
  const provenanceItems = [];

  for (const enr of enrichments) {
    emails.push(...toStringList(enr.emails, 'email'));
    phones.push(...toStringList(enr.phones, 'phone'));

    const handle = cleanInstagramHandle(enr.instagram_handle);
    if (handle) igHandles.push(handle);
    for (const h of toStringList(enr.instagram_handles)) {
      const ch = cleanInstagramHandle(h);
      if (ch) igHandles.push(ch);
    }
    if (typeof enr.instagram_url === 'string' && enr.instagram_url.trim()) {
      igUrls.push(enr.instagram_url.trim());
    }

    if (enr.socials && typeof enr.socials === 'object') {
      for (const [network, val] of Object.entries(enr.socials)) {
        const list = toStringList(val);
        if (list.length === 0) continue;
        if (!socialsMap[network]) {
          socialsMap[network] = { values: [], sawArray: false };
        }
        if (Array.isArray(val)) socialsMap[network].sawArray = true;
        socialsMap[network].values.push(...list);
      }
    }

    if (typeof enr.description === 'string') {
      const desc = enr.description.trim();
      if (desc && (!bestDescription || desc.length > bestDescription.length)) {
        bestDescription = desc;
      }
    }

    if (Number.isFinite(Number(enr.pages_crawled))) {
      hasPagesCrawled = true;
      maxPagesCrawled = Math.max(maxPagesCrawled, Number(enr.pages_crawled));
    }

    if (enr.provenance !== undefined && enr.provenance !== null) {
      if (Array.isArray(enr.provenance)) provenanceItems.push(...enr.provenance);
      else provenanceItems.push(enr.provenance);
    }

    qualityFlags.push(...toStringList(enr.quality_flags));
  }

  const uniqueIgHandles = uniqStrings(igHandles);
  const uniqueIgUrls = uniqStrings(igUrls);
  const uniqueEmails = uniqStrings(emails);
  const uniquePhones = uniqPhones(phones);

  if (uniqueIgUrls.length > 0) {
    if (!socialsMap.instagram) {
      socialsMap.instagram = { values: [], sawArray: uniqueIgUrls.length > 1 };
    }
    socialsMap.instagram.values.push(...uniqueIgUrls);
  }

  /** @type {Record<string, string | string[]>} */
  const mergedSocials = {};
  for (const [network, bucket] of Object.entries(socialsMap)) {
    const uniq = uniqStrings(bucket.values);
    if (uniq.length === 0) continue;
    mergedSocials[network] = bucket.sawArray || uniq.length > 1 ? uniq : uniq[0];
  }

  /** @type {Record<string, any>} */
  const merged = {
    ...enrichments[0],
    instagram_handle: uniqueIgHandles[0] || null,
    instagram_url:
      uniqueIgUrls[0] ||
      (uniqueIgHandles[0] ? `https://www.instagram.com/${uniqueIgHandles[0]}/` : null),
    socials: mergedSocials,
    emails: uniqueEmails,
    phones: uniquePhones,
    description: bestDescription,
    quality_flags: uniqStrings(qualityFlags),
  };

  if (uniqueIgHandles.length > 0) {
    merged.instagram_handles = uniqueIgHandles;
  }
  if (hasPagesCrawled) {
    merged.pages_crawled = maxPagesCrawled;
  }
  if (provenanceItems.length > 0) {
    merged.provenance = provenanceItems.length === 1 ? provenanceItems[0] : provenanceItems;
  }

  return merged;
}

/**
 * Merge a cluster of duplicate place records into a single clean record without
 * mutating any input object.
 *
 * @param {Array<Record<string, any>>} orderedMembers primary first
 * @returns {Record<string, any>}
 */
function mergeCluster(orderedMembers) {
  const primary = orderedMembers[0];
  if (orderedMembers.length === 1) {
    return { ...primary };
  }

  const website = pickScalar(orderedMembers, 'website');
  const host = registrableHost(pickScalar(orderedMembers, 'host') || website || '') || null;

  let lat = null;
  let lon = null;
  for (const m of orderedMembers) {
    if (hasValidCoords(m)) {
      lat = Number(m.lat);
      lon = Number(m.lon);
      break;
    }
  }

  let bestStatus = primary.status || 'pending';
  let bestRank = STATUS_RANK[String(bestStatus)] || 0;
  for (const m of orderedMembers) {
    const r = STATUS_RANK[String(m.status || '')] || 0;
    if (r > bestRank) {
      bestRank = r;
      bestStatus = m.status;
    }
  }

  const discoveredDates = orderedMembers
    .map((m) => (typeof m.discovered_at === 'string' ? m.discovered_at : ''))
    .filter(Boolean)
    .sort();
  const enrichedDates = orderedMembers
    .map((m) => (typeof m.enriched_at === 'string' ? m.enriched_at : ''))
    .filter(Boolean)
    .sort();
  const updatedDates = orderedMembers
    .map((m) => (typeof m.updated_at === 'string' ? m.updated_at : ''))
    .filter(Boolean)
    .sort();

  const sourceIds = uniqStrings(
    orderedMembers.flatMap((m) => [
      ...(Array.isArray(m.source_ids) ? m.source_ids : []),
      m.source_id,
      m.id,
    ]),
  );

  const mergedEnrichment = mergeEnrichments(orderedMembers);

  const result = {
    ...primary,
    name: pickBestName(orderedMembers),
    category: pickScalar(orderedMembers, 'category'),
    website,
    host,
    address: pickScalar(orderedMembers, 'address'),
    city: pickScalar(orderedMembers, 'city'),
    region: pickScalar(orderedMembers, 'region'),
    postcode: pickScalar(orderedMembers, 'postcode'),
    country: pickScalar(orderedMembers, 'country'),
    lat,
    lon,
    status: bestStatus,
    enrichment: mergedEnrichment,
    source_ids: sourceIds,
    merged_ids: orderedMembers.slice(1).map((m) => m.id),
  };

  if (discoveredDates.length > 0) result.discovered_at = discoveredDates[0];
  if (enrichedDates.length > 0) result.enriched_at = enrichedDates[enrichedDates.length - 1];
  if (updatedDates.length > 0) result.updated_at = updatedDates[updatedDates.length - 1];

  return result;
}

/**
 * Deterministically cluster and merge duplicate places across three rules:
 * 1. Same non-empty registrable host (excluding shared platforms like facebook.com,
 *    instagram.com, linktr.ee, wixsite.com, wordpress.com, blogspot.com).
 * 2. Same normalized primary phone number.
 * 3. Same normalized organization name + either same postcode or within `distanceKm`.
 *
 * @param {Array<Record<string, any>>} places
 * @param {{ distanceKm?: number }} [options]
 * @returns {DedupeResult}
 */
export function dedupePlaces(places, { distanceKm = 0.25 } = {}) {
  const list = Array.from(places || []);
  const n = list.length;
  if (n === 0) {
    return { unique: [], mergedCount: 0, groups: [] };
  }

  // Disjoint Set Union with deterministic lowest-index root tie-breaking.
  const parent = Array.from({ length: n }, (_, i) => i);
  /** @type {Map<number, string>} root -> first merge reason */
  const clusterReason = new Map();

  /** @param {number} x */
  function find(x) {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (parent[cur] !== r) {
      const next = parent[cur];
      parent[cur] = r;
      cur = next;
    }
    return r;
  }

  /**
   * @param {number} a
   * @param {number} b
   * @param {string} reason
   */
  function union(a, b, reason) {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    const keep = Math.min(ra, rb);
    const drop = Math.max(ra, rb);
    parent[drop] = keep;
    if (!clusterReason.has(keep)) {
      clusterReason.set(keep, clusterReason.get(drop) || reason);
    }
  }

  // Precompute normalized features for every record.
  const hosts = list.map((p) => getClusterableHost(p));
  const phoneKeys = list.map((p) => normalizePhoneKey(getPrimaryPhone(p)));
  const normNames = list.map((p) => normalizeOrgName(p.name));
  const postcodes = list.map((p) => normalizePostcode(p.postcode));
  const coordOk = list.map((p) => hasValidCoords(p));

  // Pass 1: Same non-shared registrable host.
  /** @type {Map<string, number>} */
  const byHost = new Map();
  for (let i = 0; i < n; i++) {
    const h = hosts[i];
    if (!h) continue;
    const prev = byHost.get(h);
    if (prev !== undefined) {
      union(prev, i, 'same_host');
    } else {
      byHost.set(h, i);
    }
  }

  // Pass 2: Same normalized primary phone number.
  /** @type {Map<string, number>} */
  const byPhone = new Map();
  for (let i = 0; i < n; i++) {
    const ph = phoneKeys[i];
    if (!ph) continue;
    const prev = byPhone.get(ph);
    if (prev !== undefined) {
      union(prev, i, 'same_phone');
    } else {
      byPhone.set(ph, i);
    }
  }

  // Pass 3: Same normalized org name + same postcode or within `distanceKm`.
  /** @type {Map<string, number[]>} */
  const byName = new Map();
  for (let i = 0; i < n; i++) {
    const nm = normNames[i];
    if (nm.length < 2) continue;
    let bucket = byName.get(nm);
    if (!bucket) {
      bucket = [];
      byName.set(nm, bucket);
    }
    bucket.push(i);
  }

  const maxDist = Number.isFinite(Number(distanceKm)) ? Number(distanceKm) : 0.25;
  for (const indices of byName.values()) {
    if (indices.length < 2) continue;
    for (let a = 0; a < indices.length; a++) {
      const i = indices[a];
      for (let b = a + 1; b < indices.length; b++) {
        const j = indices[b];
        if (find(i) === find(j)) continue;
        if (postcodes[i] && postcodes[i] === postcodes[j]) {
          union(i, j, 'name_postcode');
          continue;
        }
        if (coordOk[i] && coordOk[j]) {
          const d = haversineKm(
            Number(list[i].lat),
            Number(list[i].lon),
            Number(list[j].lat),
            Number(list[j].lon),
          );
          if (d <= maxDist) {
            union(i, j, 'name_geo');
          }
        }
      }
    }
  }

  // Collect clusters in deterministic order of their lowest original index.
  /** @type {Map<number, number[]>} */
  const clusters = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    let bucket = clusters.get(root);
    if (!bucket) {
      bucket = [];
      clusters.set(root, bucket);
    }
    bucket.push(i);
  }

  /** @type {Array<Record<string, any>>} */
  const unique = [];
  /** @type {DedupeGroup[]} */
  const groups = [];

  for (const [root, memberIndices] of clusters.entries()) {
    if (memberIndices.length === 1) {
      unique.push({ ...list[memberIndices[0]] });
      continue;
    }

    // Choose richest member as primary (earliest index breaks ties).
    const ranked = memberIndices
      .map((idx) => ({ idx, score: richnessScore(list[idx]) }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx);

    const orderedMembers = ranked.map((r) => list[r.idx]);
    const merged = mergeCluster(orderedMembers);
    unique.push(merged);

    groups.push({
      primaryId: String(orderedMembers[0].id ?? ranked[0].idx),
      mergedIds: orderedMembers.slice(1).map((m, k) => String(m.id ?? ranked[k + 1].idx)),
      reason: clusterReason.get(root) || 'duplicate',
    });
  }

  return {
    unique,
    mergedCount: n - unique.length,
    groups,
  };
}
