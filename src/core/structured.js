import { normalizeUrl, uniqStrings } from './util.js';
import { decodeEntities, htmlToText, stripNonContent } from './html.js';

/**
 * @typedef {object} StructuredAddress
 * @property {string | null} street
 * @property {string | null} city
 * @property {string | null} region
 * @property {string | null} postcode
 * @property {string | null} country
 * @property {string | null} formatted
 */

/**
 * @typedef {object} StructuredGeo
 * @property {number} lat
 * @property {number} lon
 */

/**
 * @typedef {object} StructuredData
 * @property {string | null} name
 * @property {string[]} types
 * @property {string | null} description
 * @property {string | null} website
 * @property {string[]} emails
 * @property {string[]} phones
 * @property {string[]} sameAs
 * @property {StructuredAddress | null} address
 * @property {StructuredGeo | null} geo
 * @property {string[]} openingHours
 */

const LD_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*(?:"application\/ld\+json(?:\s*;[^"]*)?"|'application\/ld\+json(?:\s*;[^']*)?'|application\/ld\+json\b)[^>]*>([\s\S]*?)<\/script\s*>/gi;

const ADDRESS_TAG_RE = /<address\b[^>]*>([\s\S]*?)<\/address\s*>/gi;

const PRIMARY_TYPES = new Set([
  'localbusiness', 'animalshelter', 'veterinarycare', 'ngo', 'nonprofit', 'charity',
  'store', 'restaurant', 'hotel', 'professionalservice', 'accountingservice',
  'legalservice', 'financialservice', 'attorney', 'dentist', 'physician', 'hospital',
  'pharmacy', 'medicalbusiness', 'medicalclinic', 'medicalorganization', 'optician',
  'notary', 'autorepair', 'automotivebusiness', 'gasstation', 'bakery', 'barorpub',
  'bar', 'pub', 'cafeorcoffeeshop', 'fastfoodrestaurant', 'foodestablishment',
  'healthandbeautybusiness', 'homeandconstructionbusiness', 'lodgingbusiness',
  'bedandbreakfast', 'motel', 'resort', 'hostel', 'campground', 'realestateagent',
  'insuranceagency', 'travelagency', 'plumber', 'electrician', 'generalcontractor',
  'roofingcontractor', 'housepainter', 'locksmith', 'movingcompany', 'beautysalon',
  'hairsalon', 'dayspa', 'nailsalon', 'petstore', 'florist', 'bookstore',
  'clothingstore', 'grocerystore', 'hardwarestore', 'jewelrystore', 'furniturestore',
  'library', 'childcare', 'sportsactivitylocation', 'entertainmentbusiness',
  'emergencyservice', 'civicstructure', 'communitycenter', 'museum', 'zoo',
]);

const PRIMARY_SUFFIX_RE =
  /(?:business|service|services|store|shop|agency|contractor|company|restaurant|salon|clinic|practice|firm|studio|school|shelter|rescue|center|centre|hospital|pharmacy|care|club|association|foundation)$/i;

const SECONDARY_TYPES = new Set([
  'organization', 'corporation', 'onlinebusiness', 'onlinestore',
  'educationalorganization', 'governmentorganization', 'performinggroup',
  'sportsorganization', 'newsmediaorganization', 'researchorganization',
  'fundingagency', 'consortium', 'project',
]);

const SECONDARY_SUFFIX_RE = /organization$/i;

const PLACE_TYPES = new Set(['place', 'touristattraction', 'park', 'landmarksorhistoricalbuildings']);

const PAGE_TYPES = new Set([
  'website', 'webpage', 'aboutpage', 'contactpage', 'collectionpage', 'profilepage', 'itempage',
]);

const ADDRESS_NON_STREET_LINE_RE =
  /^(?:tel(?:efon|ephone)?|phone|fon|fax|mobil|mobile|handy|e-?mail|mail|web(?:site)?|www|http|https|öffnungszeiten|opening\s*hours|sprechzeiten|ust[.-]?id|vat|iban|bic)\b/i;

const ADDRESS_LABEL_PREFIX_RE =
  /^(?:adresse|anschrift|postanschrift|standort|sitz|address|location|registered\s*(?:office|address))\s*[:\-–]\s*/i;

const EU_POSTCODE_CITY_RE = /^(?:[A-Z]{1,2}\s*-\s*)?(\d{4,5})\s+([^\d,]{2,60})$/;
const UK_POSTCODE_RE = /\b([A-PR-UWYZ][A-HK-Y]?\d[ABEHMNPRV-Y\d]?\s*\d[ABD-HJLNP-UW-Z]{2})\b/i;
const US_CITY_STATE_ZIP_RE = /^([^,]{2,50}),\s*([A-Z]{2})\s+(\d{5}(?:-\d{4})?)$/;

const KNOWN_COUNTRIES_RE =
  /^(?:germany|deutschland|austria|österreich|switzerland|schweiz|suisse|united kingdom|uk|great britain|england|scotland|wales|northern ireland|ireland|france|netherlands|nederland|belgium|belgien|belgique|spain|españa|italy|italia|poland|polska|denmark|danmark|sweden|sverige|norway|norge|finland|suomi|portugal|czech republic|czechia|united states|usa|us|canada|australia|new zealand)$/i;

/**
 * Attempt to parse a single `<script type="application/ld+json">` payload with common
 * real-world repairs (CDATA/comment wrappers, HTML-escaped quotes, trailing commas).
 * @param {string} raw
 * @returns {unknown}
 */
function parseJsonLdBlock(raw) {
  let s = String(raw || '')
    .replace(/^\s*<!\[CDATA\[/i, '')
    .replace(/\]\]>\s*$/i, '')
    .replace(/^\s*<!--/, '')
    .replace(/-->\s*$/, '')
    .trim();
  if (!s) return null;

  const candidates = [s];
  if (/&(?:quot|amp|apos|lt|gt|#\d+|#x[0-9a-f]+);/i.test(s)) {
    candidates.push(decodeEntities(s));
  }

  for (const c of [...candidates]) {
    const withoutTrailingComma = c.replace(/,\s*([}\]])/g, '$1');
    if (withoutTrailingComma !== c) candidates.push(withoutTrailingComma);
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try next repair candidate
    }
  }
  return null;
}

/**
 * Flatten parsed JSON-LD values (arrays and `@graph` containers) into node objects.
 * @param {unknown} value
 * @param {object[]} out
 * @param {number} [depth=0]
 */
function flattenGraph(value, out, depth = 0) {
  if (!value || depth > 10 || out.length >= 500) return;
  if (Array.isArray(value)) {
    for (const item of value) flattenGraph(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;

  const obj = /** @type {Record<string, unknown>} */ (value);
  if (Array.isArray(obj['@graph'])) {
    if (obj['@type']) out.push(obj);
    for (const item of obj['@graph']) flattenGraph(item, out, depth + 1);
    return;
  }
  out.push(obj);
}

/**
 * Extract and parse all `<script type="application/ld+json">` blocks from HTML,
 * flattening `@graph` arrays and ignoring malformed JSON blocks gracefully.
 *
 * @param {string | null | undefined} html
 * @returns {object[]}
 */
export function extractJsonLd(html) {
  if (!html || typeof html !== 'string') return [];
  /** @type {object[]} */
  const nodes = [];
  LD_SCRIPT_RE.lastIndex = 0;
  let match;
  while ((match = LD_SCRIPT_RE.exec(html))) {
    const parsed = parseJsonLdBlock(match[1]);
    if (parsed !== null && parsed !== undefined) {
      flattenGraph(parsed, nodes);
    }
    if (nodes.length >= 500) break;
  }
  return nodes;
}

/**
 * Extract readable text from a JSON-LD value (string, number, array, or typed object).
 * @param {unknown} value
 * @param {number} [depth=0]
 * @returns {string}
 */
function textOf(value, depth = 0) {
  if (value === null || value === undefined || depth > 4) return '';
  if (typeof value === 'string') return decodeEntities(value).replace(/\s+/g, ' ').trim();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (Array.isArray(value)) return textOf(value[0], depth + 1);
  if (typeof value === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (value);
    return textOf(obj.name ?? obj['@value'] ?? obj.value ?? obj.identifier ?? obj.url ?? '', depth + 1);
  }
  return '';
}

/**
 * Extract normalized schema.org `@type` names from a JSON-LD node.
 * @param {Record<string, unknown>} node
 * @returns {string[]}
 */
function typesOf(node) {
  const raw = node?.['@type'];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .filter((t) => typeof t === 'string')
    .map((t) => t.replace(/^.*[/#]/, '').trim())
    .filter(Boolean);
}

/**
 * Rank a schema.org node by specificity for business/organization extraction.
 * @param {string[]} types
 * @returns {number}
 */
function rankTypes(types) {
  let rank = 0;
  for (const t of types) {
    const lower = t.toLowerCase();
    if (PRIMARY_TYPES.has(lower) || PRIMARY_SUFFIX_RE.test(lower)) {
      rank = Math.max(rank, 4);
    } else if (SECONDARY_TYPES.has(lower) || SECONDARY_SUFFIX_RE.test(lower)) {
      rank = Math.max(rank, 3);
    } else if (PLACE_TYPES.has(lower)) {
      rank = Math.max(rank, 2);
    } else if (PAGE_TYPES.has(lower)) {
      rank = Math.max(rank, 1);
    }
  }
  return rank;
}

/**
 * Index all nodes carrying an `@id` and collect all typed nodes (including nested ones).
 * @param {unknown} value
 * @param {Map<string, Record<string, unknown>>} idMap
 * @param {Record<string, unknown>[]} typedNodes
 * @param {Set<object>} visited
 * @param {number} [depth=0]
 */
function indexTree(value, idMap, typedNodes, visited, depth = 0) {
  if (!value || depth > 12 || typedNodes.length >= 600) return;
  if (Array.isArray(value)) {
    for (const item of value) indexTree(item, idMap, typedNodes, visited, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  if (visited.has(value)) return;
  visited.add(value);

  const obj = /** @type {Record<string, unknown>} */ (value);
  const id = typeof obj['@id'] === 'string' ? obj['@id'].trim() : '';
  if (id) {
    const existing = idMap.get(id);
    // Prefer the richer definition over a bare `{ "@id": "..." }` reference stub.
    if (!existing || Object.keys(obj).length > Object.keys(existing).length) {
      idMap.set(id, obj);
    }
  }
  if (obj['@type']) {
    typedNodes.push(obj);
  }
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    if (v && typeof v === 'object') {
      indexTree(v, idMap, typedNodes, visited, depth + 1);
    }
  }
}

/**
 * Resolve a `{ "@id": "..." }` reference node against the document `@id` index.
 * @param {unknown} value
 * @param {Map<string, Record<string, unknown>>} idMap
 * @returns {unknown}
 */
function resolveRef(value, idMap) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === '@id' && typeof obj['@id'] === 'string') {
    return idMap.get(obj['@id'].trim()) || obj;
  }
  return obj;
}

/**
 * Parse a numeric coordinate within `[-limit, limit]`, rejecting zero/NaN.
 * @param {unknown} raw
 * @param {number} limit
 * @returns {number | null}
 */
function parseCoord(raw, limit) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(n) || Math.abs(n) > limit) return null;
  return n;
}

/**
 * Parse a `PostalAddress` object or address string into `StructuredAddress`.
 * @param {unknown} rawAddr
 * @param {Map<string, Record<string, unknown>>} idMap
 * @returns {StructuredAddress | null}
 */
function parseStructuredAddress(rawAddr, idMap) {
  const first = Array.isArray(rawAddr) ? rawAddr[0] : rawAddr;
  const resolved = resolveRef(first, idMap);
  if (!resolved) return null;

  if (typeof resolved === 'string') {
    const formatted = textOf(resolved);
    if (formatted.length < 6 || KNOWN_COUNTRIES_RE.test(formatted)) return null;
    return {
      street: null,
      city: null,
      region: null,
      postcode: null,
      country: null,
      formatted,
    };
  }

  if (typeof resolved !== 'object') return null;
  const addr = /** @type {Record<string, unknown>} */ (resolved);

  const street = textOf(addr.streetAddress) || null;
  const city = textOf(addr.addressLocality) || null;
  const region = textOf(addr.addressRegion) || null;
  const postcode = textOf(addr.postalCode) || null;
  const country = textOf(addr.addressCountry) || null;

  if (!street && !city && !postcode) {
    const fallbackName = textOf(addr.name);
    if (fallbackName.length >= 6 && !KNOWN_COUNTRIES_RE.test(fallbackName)) {
      return { street: null, city: null, region, postcode: null, country, formatted: fallbackName };
    }
    return null;
  }

  const parts = [street, city, region, postcode, country].filter(Boolean);
  return {
    street,
    city,
    region,
    postcode,
    country,
    formatted: parts.length ? parts.join(', ') : null,
  };
}

/**
 * Fallback parser for HTML `<address>` elements when JSON-LD lacks an address.
 * @param {string} html
 * @returns {StructuredAddress | null}
 */
function extractHtmlAddressFallback(html) {
  const cleanHtml = stripNonContent(html, ['script', 'style', 'noscript', 'svg', 'template']);
  ADDRESS_TAG_RE.lastIndex = 0;

  let match;
  while ((match = ADDRESS_TAG_RE.exec(cleanHtml))) {
    const innerText = htmlToText(match[1]);
    if (!innerText) continue;

    const lines = innerText
      .split('\n')
      .map((line) => line.replace(ADDRESS_LABEL_PREFIX_RE, '').trim())
      .filter((line) => {
        if (!line || line.length > 100) return false;
        if (ADDRESS_NON_STREET_LINE_RE.test(line)) return false;
        if (/@|https?:\/\/|\bwww\./i.test(line)) return false;
        return true;
      });

    if (lines.length === 0) continue;

    // Expand single-line comma-separated addresses when analyzing components
    const segments = lines.length === 1 && lines[0].includes(',')
      ? lines[0].split(',').map((s) => s.trim()).filter(Boolean)
      : lines;

    const formatted = segments.join(', ');
    if (formatted.length < 6 || formatted.length > 300) continue;
    if (KNOWN_COUNTRIES_RE.test(formatted)) continue;
    if (!/\d/.test(formatted) && segments.length < 2) continue;

    /** @type {string | null} */
    let street = null;
    /** @type {string | null} */
    let city = null;
    /** @type {string | null} */
    let region = null;
    /** @type {string | null} */
    let postcode = null;
    /** @type {string | null} */
    let country = null;

    const remaining = [];
    for (const seg of segments) {
      if (!country && KNOWN_COUNTRIES_RE.test(seg)) {
        country = seg;
        continue;
      }

      const euMatch = seg.match(EU_POSTCODE_CITY_RE);
      if (euMatch && !postcode) {
        postcode = euMatch[1];
        city = euMatch[2].trim();
        continue;
      }

      const usMatch = seg.match(US_CITY_STATE_ZIP_RE);
      if (usMatch && !postcode) {
        city = usMatch[1].trim();
        region = usMatch[2].trim();
        postcode = usMatch[3].trim();
        continue;
      }

      const ukMatch = seg.match(UK_POSTCODE_RE);
      if (ukMatch && !postcode) {
        postcode = ukMatch[1].toUpperCase().replace(/\s+/, ' ');
        const rest = seg.replace(UK_POSTCODE_RE, '').replace(/[,\s]+$/g, '').trim();
        if (rest && !city) city = rest;
        continue;
      }

      remaining.push(seg);
    }

    // First remaining line containing a street number (or last street-like line before city)
    const streetIdx = remaining.findIndex((s) => /\d/.test(s));
    if (streetIdx >= 0) {
      street = remaining[streetIdx];
      if (!city && remaining[streetIdx + 1] && !/\d/.test(remaining[streetIdx + 1])) {
        city = remaining[streetIdx + 1];
      }
    }

    return {
      street,
      city,
      region,
      postcode,
      country,
      formatted,
    };
  }

  return null;
}

/**
 * Format a schema.org `OpeningHoursSpecification` entry into a readable string.
 * @param {unknown} spec
 * @param {Map<string, Record<string, unknown>>} idMap
 * @returns {string}
 */
function formatOpeningHoursSpec(spec, idMap) {
  const resolved = resolveRef(spec, idMap);
  if (!resolved) return '';
  if (typeof resolved === 'string') return textOf(resolved);
  if (typeof resolved !== 'object') return '';

  const obj = /** @type {Record<string, unknown>} */ (resolved);
  const rawDays = Array.isArray(obj.dayOfWeek) ? obj.dayOfWeek : [obj.dayOfWeek];
  const days = rawDays
    .map((d) => textOf(d).replace(/^.*[/#]/, '').trim())
    .filter(Boolean)
    .join(',');
  const opens = textOf(obj.opens);
  const closes = textOf(obj.closes);

  if (!days && !opens) return '';
  if (!opens) return days;
  return `${days}${days ? ' ' : ''}${opens}${closes ? `-${closes}` : ''}`.trim();
}

/**
 * Clean a JSON-LD email value.
 * @param {unknown} raw
 * @returns {string | null}
 */
function cleanLdEmail(raw) {
  const s = textOf(raw)
    .replace(/^mailto:/i, '')
    .split('?')[0]
    .trim()
    .toLowerCase();
  if (!s || s.length > 120) return null;
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(s)) return null;
  return s;
}

/**
 * Clean a JSON-LD telephone value.
 * @param {unknown} raw
 * @returns {string | null}
 */
function cleanLdPhone(raw) {
  const s = textOf(raw).replace(/^tel:/i, '').trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return s;
}

/**
 * Extract structured organization/business facts from JSON-LD (schema.org) with an
 * HTML `<address>` fallback when JSON-LD does not supply a postal address.
 *
 * Collects all `sameAs` URLs across nodes so social extractors can harvest
 * declared Instagram and other social profiles.
 *
 * @param {string | null | undefined} html
 * @param {string} [baseUrl]
 * @returns {StructuredData}
 */
export function extractStructured(html, baseUrl) {
  /** @type {StructuredData} */
  const result = {
    name: null,
    types: [],
    description: null,
    website: null,
    emails: [],
    phones: [],
    sameAs: [],
    address: null,
    geo: null,
    openingHours: [],
  };

  if (!html || typeof html !== 'string') return result;

  const rootNodes = extractJsonLd(html);

  /** @type {Map<string, Record<string, unknown>>} */
  const idMap = new Map();
  /** @type {Record<string, unknown>[]} */
  const typedNodes = [];
  const visited = new Set();
  for (const node of rootNodes) {
    indexTree(node, idMap, typedNodes, visited);
  }

  /** @type {Array<{ node: Record<string, unknown>, types: string[], rank: number, order: number }>} */
  const ranked = [];
  let seq = 0;
  for (const node of typedNodes) {
    const types = typesOf(node);
    if (!types.length) continue;
    const rank = rankTypes(types);
    if (rank > 0) {
      ranked.push({ node, types, rank, order: seq++ });
    }
  }

  ranked.sort((a, b) => b.rank - a.rank || a.order - b.order);

  const hasOrgOrPlace = ranked.some((entry) => entry.rank >= 2);
  /** @type {string[]} */
  const collectedTypes = [];
  /** @type {string[]} */
  const emails = [];
  /** @type {string[]} */
  const phones = [];
  /** @type {string[]} */
  const sameAs = [];
  /** @type {string[]} */
  const openingHours = [];

  for (const { node, types, rank } of ranked) {
    // Skip page-level nodes once primary org/business metadata is being read,
    // except to harvest any stray `sameAs` links they may declare.
    const isPageOnly = rank === 1 && hasOrgOrPlace;

    if (!isPageOnly) {
      for (const t of types) {
        if (!hasOrgOrPlace || !PAGE_TYPES.has(t.toLowerCase())) {
          collectedTypes.push(t);
        }
      }

      if (!result.name) {
        const candidateName = textOf(node.name) || textOf(node.legalName);
        if (candidateName && candidateName.length >= 2 && candidateName.length <= 200) {
          result.name = candidateName;
        }
      }

      if (!result.description) {
        const desc = textOf(node.description);
        if (desc) result.description = desc;
      }

      if (!result.website) {
        const rawUrl = textOf(node.url);
        const norm = normalizeUrl(rawUrl, baseUrl);
        if (norm) result.website = norm;
      }

      for (const rawEmail of [].concat(node.email ?? [])) {
        const cleaned = cleanLdEmail(rawEmail);
        if (cleaned) emails.push(cleaned);
      }

      for (const rawPhone of [].concat(node.telephone ?? [])) {
        const cleaned = cleanLdPhone(rawPhone);
        if (cleaned) phones.push(cleaned);
      }

      for (const rawCp of [].concat(node.contactPoint ?? node.contactPoints ?? [])) {
        const cp = resolveRef(rawCp, idMap);
        if (!cp || typeof cp !== 'object') continue;
        const cpObj = /** @type {Record<string, unknown>} */ (cp);
        for (const rawEmail of [].concat(cpObj.email ?? [])) {
          const cleaned = cleanLdEmail(rawEmail);
          if (cleaned) emails.push(cleaned);
        }
        for (const rawPhone of [].concat(cpObj.telephone ?? [])) {
          const cleaned = cleanLdPhone(rawPhone);
          if (cleaned) phones.push(cleaned);
        }
      }

      if (!result.address) {
        const loc = resolveRef(node.location, idMap);
        const locAddr = loc && typeof loc === 'object' ? /** @type {Record<string, unknown>} */ (loc).address : null;
        result.address =
          parseStructuredAddress(node.address, idMap) ||
          parseStructuredAddress(locAddr, idMap);
      }

      if (!result.geo) {
        const loc = resolveRef(node.location, idMap);
        const rawGeo =
          node.geo ??
          (loc && typeof loc === 'object' ? /** @type {Record<string, unknown>} */ (loc).geo : null);
        const geoFirst = resolveRef(Array.isArray(rawGeo) ? rawGeo[0] : rawGeo, idMap);
        let lat = null;
        let lon = null;
        if (geoFirst && typeof geoFirst === 'object') {
          const g = /** @type {Record<string, unknown>} */ (geoFirst);
          lat = parseCoord(g.latitude, 90);
          lon = parseCoord(g.longitude, 180);
        }
        if (lat === null || lon === null) {
          lat = parseCoord(node.latitude, 90);
          lon = parseCoord(node.longitude, 180);
        }
        if (lat !== null && lon !== null && !(lat === 0 && lon === 0)) {
          result.geo = { lat, lon };
        }
      }

      for (const h of [].concat(node.openingHours ?? [])) {
        const s = textOf(h);
        if (s) openingHours.push(s);
      }
      for (const spec of [].concat(node.openingHoursSpecification ?? [])) {
        const formatted = formatOpeningHoursSpec(spec, idMap);
        if (formatted) openingHours.push(formatted);
      }
    }

    for (const rawSameAs of [].concat(node.sameAs ?? [])) {
      const urlStr = typeof rawSameAs === 'string' ? decodeEntities(rawSameAs).trim() : textOf(rawSameAs);
      const norm = normalizeUrl(urlStr, baseUrl);
      if (norm) sameAs.push(norm);
    }
  }

  // Also collect `sameAs` from any untyped or lower-ranked JSON-LD nodes
  for (const node of rootNodes) {
    const obj = /** @type {Record<string, unknown>} */ (node);
    if (!obj || typeof obj !== 'object') continue;
    for (const rawSameAs of [].concat(obj.sameAs ?? [])) {
      const urlStr = typeof rawSameAs === 'string' ? decodeEntities(rawSameAs).trim() : textOf(rawSameAs);
      const norm = normalizeUrl(urlStr, baseUrl);
      if (norm) sameAs.push(norm);
    }
  }

  if (!result.address) {
    result.address = extractHtmlAddressFallback(html);
  }

  result.types = uniqStrings(collectedTypes);
  result.emails = uniqStrings(emails);
  result.phones = uniqStrings(phones);
  result.sameAs = uniqStrings(sameAs);
  result.openingHours = uniqStrings(openingHours);

  return result;
}
