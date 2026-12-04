import { DiskCache } from '../core/cache.js';
import { DEFAULT_USER_AGENT, hostOf, normalizeUrl, sleep } from '../core/util.js';

/**
 * @typedef {Object} OsmTagFilter
 * @property {string} key - OpenStreetMap tag key (e.g. `'amenity'`, `'shop'`).
 * @property {string | null} value - Exact tag value, regex pattern, or `null` for any value (`key=*`).
 * @property {boolean} [regex] - When true, match `value` using Overpass regex `~`.
 * @property {boolean} [exactAnchor] - When true with `regex`, anchor as `^(value)$`.
 */

/**
 * @typedef {Object} OsmArea
 * @property {string} displayName
 * @property {'relation' | 'way' | 'node' | null} osmType
 * @property {number | null} osmId
 * @property {number | null} areaId - Overpass area ID (`3600000000 + osmId` for relations), or `null` for bbox fallback.
 * @property {[number, number, number, number]} bbox - Bounding box in Overpass `[south, west, north, east]` order.
 * @property {string | null} countryCode - Uppercase ISO 3166-1 alpha-2 country code if known.
 */

/**
 * @typedef {Object} OsmContacts
 * @property {string | null} email
 * @property {string | null} phone
 * @property {string | null} instagram
 * @property {string | null} facebook
 */

/**
 * @typedef {Object} Place
 * @property {string} id
 * @property {string} source
 * @property {string} source_id
 * @property {string | null} name
 * @property {string | null} category
 * @property {string | null} website
 * @property {string | null} host
 * @property {string | null} address
 * @property {string | null} city
 * @property {string | null} region
 * @property {string | null} postcode
 * @property {string | null} country
 * @property {number | null} lat
 * @property {number | null} lon
 * @property {OsmContacts} osm_contacts
 * @property {Record<string, any>} raw
 */

export const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';

export const OVERPASS_ENDPOINTS = Object.freeze([
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
]);

export const OSM_ATTRIBUTION = 'OpenStreetMap contributors (ODbL)';

const ALL_BUSINESS_AMENITIES = [
  'restaurant', 'cafe', 'pub', 'bar', 'fast_food', 'bank', 'pharmacy',
  'dentist', 'doctors', 'clinic', 'veterinary', 'animal_shelter', 'fuel',
  'car_rental', 'car_wash', 'driving_school', 'childcare', 'nightclub',
  'funeral_directors', 'post_office', 'gym',
].join('|');

const ALL_BUSINESS_TOURISM = [
  'hotel', 'guest_house', 'hostel', 'motel', 'apartment',
].join('|');

/**
 * Curated global OpenStreetMap tag presets for common business & organization niches.
 * @type {Record<string, ReadonlyArray<OsmTagFilter>>}
 */
export const OSM_PRESETS = Object.freeze({
  animal_shelter: Object.freeze([
    Object.freeze({ key: 'amenity', value: 'animal_shelter' }),
    Object.freeze({ key: 'animal_shelter', value: null }),
  ]),
  animal_boarding: Object.freeze([
    Object.freeze({ key: 'amenity', value: 'animal_boarding' }),
  ]),
  vet: Object.freeze([
    Object.freeze({ key: 'amenity', value: 'veterinary' }),
  ]),
  pet_shop: Object.freeze([
    Object.freeze({ key: 'shop', value: 'pet' }),
  ]),
  accountant: Object.freeze([
    Object.freeze({ key: 'office', value: 'accountant' }),
    Object.freeze({ key: 'office', value: 'tax_advisor' }),
  ]),
  lawyer: Object.freeze([
    Object.freeze({ key: 'office', value: 'lawyer' }),
    Object.freeze({ key: 'office', value: 'notary' }),
  ]),
  dentist: Object.freeze([
    Object.freeze({ key: 'amenity', value: 'dentist' }),
    Object.freeze({ key: 'healthcare', value: 'dentist' }),
  ]),
  doctor: Object.freeze([
    Object.freeze({ key: 'amenity', value: 'doctors' }),
    Object.freeze({ key: 'amenity', value: 'clinic' }),
    Object.freeze({ key: 'healthcare', value: 'doctor' }),
  ]),
  restaurant: Object.freeze([
    Object.freeze({ key: 'amenity', value: 'restaurant' }),
  ]),
  cafe: Object.freeze([
    Object.freeze({ key: 'amenity', value: 'cafe' }),
  ]),
  bakery: Object.freeze([
    Object.freeze({ key: 'shop', value: 'bakery' }),
  ]),
  hotel: Object.freeze([
    Object.freeze({ key: 'tourism', value: 'hotel' }),
    Object.freeze({ key: 'tourism', value: 'guest_house' }),
    Object.freeze({ key: 'tourism', value: 'hostel' }),
    Object.freeze({ key: 'tourism', value: 'motel' }),
  ]),
  gym: Object.freeze([
    Object.freeze({ key: 'leisure', value: 'fitness_centre' }),
    Object.freeze({ key: 'amenity', value: 'gym' }),
  ]),
  charity: Object.freeze([
    Object.freeze({ key: 'office', value: 'charity' }),
    Object.freeze({ key: 'office', value: 'ngo' }),
    Object.freeze({ key: 'office', value: 'association' }),
    Object.freeze({ key: 'shop', value: 'charity' }),
  ]),
  plumber: Object.freeze([
    Object.freeze({ key: 'craft', value: 'plumber' }),
  ]),
  electrician: Object.freeze([
    Object.freeze({ key: 'craft', value: 'electrician' }),
  ]),
  real_estate: Object.freeze([
    Object.freeze({ key: 'office', value: 'estate_agent' }),
  ]),
  hairdresser: Object.freeze([
    Object.freeze({ key: 'shop', value: 'hairdresser' }),
    Object.freeze({ key: 'shop', value: 'beauty' }),
  ]),
  pharmacy: Object.freeze([
    Object.freeze({ key: 'amenity', value: 'pharmacy' }),
  ]),
  all_businesses: Object.freeze([
    Object.freeze({ key: 'shop', value: null }),
    Object.freeze({ key: 'office', value: null }),
    Object.freeze({ key: 'craft', value: null }),
    Object.freeze({ key: 'healthcare', value: null }),
    Object.freeze({ key: 'amenity', value: ALL_BUSINESS_AMENITIES, regex: true, exactAnchor: true }),
    Object.freeze({ key: 'tourism', value: ALL_BUSINESS_TOURISM, regex: true, exactAnchor: true }),
  ]),
});

/**
 * Friendly aliases mapped to canonical `OSM_PRESETS` keys.
 * Keys are normalized (lowercase, `-` and spaces converted to `_`).
 * @type {Record<string, string>}
 */
export const OSM_PRESET_ALIASES = Object.freeze({
  dog_shelter: 'animal_shelter',
  dog_shelters: 'animal_shelter',
  shelters: 'animal_shelter',
  shelter: 'animal_shelter',
  tierheim: 'animal_shelter',
  tierheime: 'animal_shelter',
  animal_shelters: 'animal_shelter',
  pet_shelter: 'animal_shelter',
  animal_rescue: 'animal_shelter',
  dog_boarding: 'animal_boarding',
  kennel: 'animal_boarding',
  pet_hotel: 'animal_boarding',
  veterinary: 'vet',
  veterinarian: 'vet',
  vets: 'vet',
  tierarzt: 'vet',
  pet_store: 'pet_shop',
  pets: 'pet_shop',
  accountants: 'accountant',
  accounting: 'accountant',
  tax_advisor: 'accountant',
  steuerberater: 'accountant',
  lawyers: 'lawyer',
  solicitor: 'lawyer',
  solicitors: 'lawyer',
  attorney: 'lawyer',
  notary: 'lawyer',
  law_firm: 'lawyer',
  rechtsanwalt: 'lawyer',
  dentists: 'dentist',
  dental: 'dentist',
  zahnarzt: 'dentist',
  doctors: 'doctor',
  clinic: 'doctor',
  restaurants: 'restaurant',
  cafes: 'cafe',
  coffee: 'cafe',
  coffee_shop: 'cafe',
  bakeries: 'bakery',
  baker: 'bakery',
  hotels: 'hotel',
  lodging: 'hotel',
  gyms: 'gym',
  fitness: 'gym',
  fitness_centre: 'gym',
  charities: 'charity',
  ngo: 'charity',
  nonprofit: 'charity',
  non_profit: 'charity',
  association: 'charity',
  verein: 'charity',
  plumbers: 'plumber',
  plumbing: 'plumber',
  electricians: 'electrician',
  estate_agent: 'real_estate',
  realtor: 'real_estate',
  immobilien: 'real_estate',
  hairdressers: 'hairdresser',
  barber: 'hairdresser',
  salon: 'hairdresser',
  friseur: 'hairdresser',
  pharmacies: 'pharmacy',
  chemist: 'pharmacy',
  apotheke: 'pharmacy',
  all: 'all_businesses',
  businesses: 'all_businesses',
});

const TAG_VALUE_TO_CATEGORY = Object.freeze({
  animal_shelter: 'animal_shelter',
  animal_boarding: 'animal_boarding',
  veterinary: 'vet',
  pet: 'pet_shop',
  accountant: 'accountant',
  tax_advisor: 'accountant',
  lawyer: 'lawyer',
  notary: 'lawyer',
  dentist: 'dentist',
  doctors: 'doctor',
  clinic: 'doctor',
  doctor: 'doctor',
  restaurant: 'restaurant',
  fast_food: 'restaurant',
  cafe: 'cafe',
  bakery: 'bakery',
  hotel: 'hotel',
  guest_house: 'hotel',
  hostel: 'hotel',
  motel: 'hotel',
  fitness_centre: 'gym',
  gym: 'gym',
  charity: 'charity',
  ngo: 'charity',
  association: 'charity',
  plumber: 'plumber',
  electrician: 'electrician',
  estate_agent: 'real_estate',
  hairdresser: 'hairdresser',
  beauty: 'hairdresser',
  pharmacy: 'pharmacy',
  chemist: 'pharmacy',
});

const VALID_OSM_KEY_RE = /^[a-zA-Z0-9:_-]+$/;
const RETRYABLE_OVERPASS_STATUS = new Set([429, 502, 503, 504]);

/**
 * Normalize a preset name or alias into snake_case lookup form.
 * @param {string} raw
 * @returns {string}
 */
function normalizePresetKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

/**
 * Resolve a preset name or alias to its canonical preset key, or null.
 * @param {string} raw
 * @returns {string | null}
 */
function resolvePresetName(raw) {
  const norm = normalizePresetKey(raw);
  if (Object.prototype.hasOwnProperty.call(OSM_PRESETS, norm)) return norm;
  if (Object.prototype.hasOwnProperty.call(OSM_PRESET_ALIASES, norm)) {
    return OSM_PRESET_ALIASES[norm];
  }
  return null;
}

/**
 * Parse a preset name, alias, comma-separated list, or raw OSM `key=value` / `key=*` / `key~regex`
 * query into normalized Overpass tag filters.
 *
 * Examples:
 * - `"animal_shelter"` -> `[{ key: 'amenity', value: 'animal_shelter' }, { key: 'animal_shelter', value: null }]`
 * - `"dog_shelter"` -> same as `"animal_shelter"`
 * - `"amenity=animal_shelter,office=ngo"` -> two exact filters
 * - `"shop=*"` -> `[{ key: 'shop', value: null }]`
 *
 * @param {string | ReadonlyArray<OsmTagFilter>} query
 * @returns {OsmTagFilter[]}
 */
export function parseOsmQuery(query) {
  if (Array.isArray(query)) {
    if (query.length === 0) {
      throw new Error('OSM query filter array must not be empty');
    }
    return query.map((item) => {
      if (!item || typeof item.key !== 'string' || !VALID_OSM_KEY_RE.test(item.key.trim())) {
        throw new Error(`Invalid OSM tag filter key: ${String(item?.key ?? '')}`);
      }
      const key = item.key.trim();
      const rawVal = item.value;
      const value = rawVal === null || rawVal === undefined || rawVal === '*' || rawVal === ''
        ? null
        : String(rawVal).trim();
      /** @type {OsmTagFilter} */
      const out = { key, value };
      if (item.regex) out.regex = true;
      if (item.exactAnchor) out.exactAnchor = true;
      return out;
    });
  }

  const raw = String(query || '').trim();
  if (!raw) {
    throw new Error('OSM query must be a non-empty preset name or key=value filter');
  }

  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error('OSM query must contain at least one preset or tag filter');
  }

  /** @type {OsmTagFilter[]} */
  const filters = [];
  const seen = new Set();

  /** @param {OsmTagFilter} f */
  const pushUnique = (f) => {
    const sig = `${f.key}|${f.regex ? '~' : '='}|${f.exactAnchor ? '^' : ''}|${f.value ?? '*'}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    filters.push(f);
  };

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    const tildeIdx = part.indexOf('~');

    if (eqIdx > 0 && (tildeIdx < 0 || eqIdx < tildeIdx)) {
      const key = part.slice(0, eqIdx).trim();
      const valRaw = part.slice(eqIdx + 1).trim();
      if (!VALID_OSM_KEY_RE.test(key)) {
        throw new Error(`Invalid OSM tag key "${key}" in filter "${part}"`);
      }
      const value = !valRaw || valRaw === '*' ? null : valRaw;
      pushUnique({ key, value });
      continue;
    }

    if (tildeIdx > 0) {
      const key = part.slice(0, tildeIdx).trim();
      const pattern = part.slice(tildeIdx + 1).trim();
      if (!VALID_OSM_KEY_RE.test(key) || !pattern) {
        throw new Error(`Invalid OSM regex filter "${part}"`);
      }
      pushUnique({ key, value: pattern, regex: true });
      continue;
    }

    const preset = resolvePresetName(part);
    if (!preset) {
      const available = Object.keys(OSM_PRESETS).join(', ');
      throw new Error(
        `Unknown OSM preset "${part}". Use a preset (${available}) or raw key=value filter (e.g. amenity=animal_shelter).`
      );
    }

    for (const f of OSM_PRESETS[preset]) {
      /** @type {OsmTagFilter} */
      const cloned = { key: f.key, value: f.value };
      if (f.regex) cloned.regex = true;
      if (f.exactAnchor) cloned.exactAnchor = true;
      pushUnique(cloned);
    }
  }

  return filters;
}

/**
 * Parse a direct bounding box string `"south,west,north,east"` or 4-number array.
 * Returns `null` if input is not a bbox string/array; throws if it looks like a bbox with invalid bounds.
 * @param {string | number[] | null | undefined} input
 * @returns {[number, number, number, number] | null}
 */
function parseDirectBbox(input) {
  let nums = null;
  if (Array.isArray(input)) {
    if (input.length !== 4) {
      throw new Error(`Bounding box array must have 4 numbers [south, west, north, east], got ${input.length}`);
    }
    nums = input.map(Number);
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(trimmed)) {
      return null;
    }
    nums = trimmed.split(',').map((n) => Number(n.trim()));
  } else {
    return null;
  }

  const [south, west, north, east] = nums;
  if (!nums.every(Number.isFinite)) {
    throw new Error(`Invalid bounding box numbers: ${String(input)}`);
  }
  if (south < -90 || north > 90 || south >= north) {
    throw new Error(`Invalid bounding box latitudes (require -90 <= south < north <= 90): ${nums.join(',')}`);
  }
  if (west < -180 || east > 180 || west >= east) {
    throw new Error(`Invalid bounding box longitudes (require -180 <= west < east <= 180): ${nums.join(',')}`);
  }
  return [south, west, north, east];
}

/**
 * Pick the best Nominatim search hit, preferring administrative relations so Overpass can use exact polygon areas.
 * @param {Array<Record<string, any>>} results
 * @returns {Record<string, any>}
 */
function pickBestNominatimResult(results) {
  const isAdminBoundary = (r) =>
    r.osm_type === 'relation' &&
    (r.category === 'boundary' || r.class === 'boundary' || r.type === 'administrative');

  return (
    results.find(isAdminBoundary) ||
    results.find((r) => r.osm_type === 'relation') ||
    results.find((r) => r.osm_type === 'way') ||
    results[0]
  );
}

/**
 * Resolve a human place query (e.g. `"Berlin, Germany"`, `"Austin, Texas"`, `"London, UK"`)
 * or direct bounding box `"south,west,north,east"` into an Overpass-ready `OsmArea`.
 *
 * Uses OpenStreetMap Nominatim with polite `User-Agent` and `DiskCache` caching.
 * Prefers administrative `relation` (`areaId = 3600000000 + osmId`) and falls back to `bbox`.
 *
 * @param {string | [number, number, number, number]} placeQuery
 * @param {{
 *   userAgent?: string,
 *   fetchImpl?: typeof fetch,
 *   cache?: DiskCache | false | null,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<OsmArea>}
 */
export async function resolveArea(placeQuery, options = {}) {
  const {
    userAgent = DEFAULT_USER_AGENT,
    fetchImpl = fetch,
    cache,
    timeoutMs = 20000,
  } = options;

  const directBbox = parseDirectBbox(placeQuery);
  if (directBbox) {
    return {
      displayName: `bbox(${directBbox.join(',')})`,
      osmType: null,
      osmId: null,
      areaId: null,
      bbox: directBbox,
      countryCode: null,
    };
  }

  const queryStr = String(placeQuery || '').trim();
  if (!queryStr) {
    throw new Error('resolveArea requires a non-empty place query or "south,west,north,east" bbox');
  }

  const activeCache = cache !== undefined
    ? (cache || null)
    : (fetchImpl === fetch ? new DiskCache() : null);

  const cacheKey = queryStr.toLowerCase();
  if (activeCache && typeof activeCache.get === 'function') {
    const cached = activeCache.get('osm-area', cacheKey);
    if (cached && Array.isArray(cached.bbox) && cached.bbox.length === 4) {
      return cached;
    }
  }

  const url = `${NOMINATIM_SEARCH_URL}?format=jsonv2&limit=5&addressdetails=1&q=${encodeURIComponent(queryStr)}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Nominatim request failed for "${queryStr}": ${err?.message || String(err)}`);
  }

  if (!response.ok) {
    throw new Error(`Nominatim returned HTTP ${response.status} for "${queryStr}"`);
  }

  let data;
  try {
    data = await response.json();
  } catch (err) {
    throw new Error(`Nominatim returned invalid JSON for "${queryStr}": ${err?.message || String(err)}`);
  }

  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`No OpenStreetMap area found for "${queryStr}"`);
  }

  const best = pickBestNominatimResult(data);
  const osmType = best.osm_type === 'relation' || best.osm_type === 'way' || best.osm_type === 'node'
    ? best.osm_type
    : null;
  const osmId = Number.isFinite(Number(best.osm_id)) ? Number(best.osm_id) : null;
  const areaId = osmType === 'relation' && osmId !== null ? 3600000000 + osmId : null;

  // Nominatim boundingbox order is [south, north, west, east]; Overpass expects [south, west, north, east].
  const bb = Array.isArray(best.boundingbox) && best.boundingbox.length === 4
    ? best.boundingbox.map(Number)
    : null;

  /** @type {[number, number, number, number]} */
  let bbox;
  if (bb && bb.every(Number.isFinite)) {
    bbox = [bb[0], bb[2], bb[1], bb[3]];
  } else if (Number.isFinite(Number(best.lat)) && Number.isFinite(Number(best.lon))) {
    const lat = Number(best.lat);
    const lon = Number(best.lon);
    bbox = [lat - 0.05, lon - 0.05, lat + 0.05, lon + 0.05];
  } else {
    throw new Error(`Nominatim result for "${queryStr}" did not include valid coordinates or boundingbox`);
  }

  const rawCountry = best.address?.country_code ? String(best.address.country_code).trim().toUpperCase() : '';

  /** @type {OsmArea} */
  const resolved = {
    displayName: String(best.display_name || queryStr),
    osmType,
    osmId,
    areaId,
    bbox,
    countryCode: rawCountry || null,
  };

  if (activeCache && typeof activeCache.set === 'function') {
    activeCache.set('osm-area', cacheKey, resolved);
  }

  return resolved;
}

/**
 * Escape a string literal for inclusion inside Overpass QL double quotes.
 * @param {string} value
 * @returns {string}
 */
function escapeOverpassString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Build an Overpass QL query for the given tag filters and area/bbox scope.
 *
 * @param {{
 *   filters: ReadonlyArray<OsmTagFilter>,
 *   areaId?: number | null,
 *   bbox?: [number, number, number, number] | null,
 *   nameRegex?: string | null,
 *   timeoutSec?: number,
 * }} params
 * @returns {string}
 */
export function buildOverpassQuery({ filters, areaId = null, bbox = null, nameRegex = null, timeoutSec = 90 }) {
  if (!Array.isArray(filters) || filters.length === 0) {
    throw new Error('buildOverpassQuery requires at least one tag filter');
  }

  const timeout = Math.max(10, Math.min(600, Math.floor(Number(timeoutSec) || 90)));
  let declare = '';
  let scope = '';

  if (Number.isInteger(areaId) && areaId > 0) {
    declare = `area(${areaId})->.searchArea;\n`;
    scope = '(area.searchArea)';
  } else if (Array.isArray(bbox) && bbox.length === 4 && bbox.every(Number.isFinite)) {
    scope = `(${bbox.join(',')})`;
  } else {
    throw new Error('buildOverpassQuery requires either a positive integer areaId or a 4-number bbox');
  }

  const nameClause = nameRegex && String(nameRegex).trim()
    ? `["name"~"${escapeOverpassString(String(nameRegex).trim())}",i]`
    : '';

  const statements = filters.map((filter) => {
    const k = escapeOverpassString(filter.key);
    let selector;
    if (filter.value === null || filter.value === undefined || filter.value === '*') {
      selector = `["${k}"]`;
    } else if (filter.regex) {
      const pattern = filter.exactAnchor
        ? `^(${escapeOverpassString(filter.value)})$`
        : escapeOverpassString(filter.value);
      selector = filter.exactAnchor ? `["${k}"~"${pattern}"]` : `["${k}"~"${pattern}",i]`;
    } else {
      selector = `["${k}"="${escapeOverpassString(filter.value)}"]`;
    }
    return `  nwr${selector}${nameClause}${scope};`;
  });

  return `[out:json][timeout:${timeout}];\n${declare}(\n${statements.join('\n')}\n);\nout center tags;`;
}

/**
 * Extract the full website URL from OSM tags without stripping branch paths or query params.
 * @param {Record<string, string>} tags
 * @returns {string | null}
 */
function extractOsmWebsite(tags) {
  const raw = String(tags['contact:website'] || tags.website || tags.url || '').trim();
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const norm = normalizeUrl(part.trim());
    if (norm) return norm;
  }
  return null;
}

/**
 * Normalize an OSM email tag value (`contact:email` or `email`).
 * @param {Record<string, string>} tags
 * @returns {string | null}
 */
function extractOsmEmail(tags) {
  const raw = String(tags['contact:email'] || tags.email || '').trim();
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const cleaned = part.trim().replace(/^mailto:/i, '').trim().toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

/**
 * Normalize an OSM phone tag value (`contact:phone`, `phone`, `contact:mobile`, `mobile`).
 * @param {Record<string, string>} tags
 * @returns {string | null}
 */
function extractOsmPhone(tags) {
  const raw = String(
    tags['contact:phone'] || tags.phone || tags['contact:mobile'] || tags.mobile || ''
  ).trim();
  if (!raw) return null;
  const first = raw.split(';')[0].trim().replace(/^tel:/i, '').trim();
  return first || null;
}

/**
 * Normalize an OSM social profile tag (Instagram or Facebook) to a clean canonical URL.
 * Accepts full URLs, `domain/handle`, `@handle`, or bare handles.
 * @param {string | undefined} rawValue
 * @param {'instagram' | 'facebook'} platform
 * @returns {string | null}
 */
function normalizeOsmSocial(rawValue, platform) {
  const raw = String(rawValue || '').trim();
  if (!raw) return null;
  const first = raw.split(';')[0].trim();
  if (!first) return null;

  const baseHost = platform === 'instagram' ? 'www.instagram.com' : 'www.facebook.com';

  if (/^https?:\/\//i.test(first) || /^(www\.)?(instagram\.com|instagr\.am|facebook\.com|fb\.com|m\.facebook\.com)\//i.test(first)) {
    const norm = normalizeUrl(first);
    if (!norm) return null;
    try {
      const u = new URL(norm);
      u.search = '';
      u.hash = '';
      return u.toString().replace(/\/+$/, '');
    } catch {
      return norm;
    }
  }

  const handle = first.replace(/^@+/, '').replace(/^\/+|\/+$/g, '').trim();
  if (!handle || /\s/.test(handle)) return null;
  return `https://${baseHost}/${handle}`;
}

/**
 * Compose a human-readable street/postal address from OSM `addr:*` tags.
 * @param {Record<string, string>} tags
 * @returns {string | null}
 */
function formatOsmAddress(tags) {
  if (tags['addr:full'] && String(tags['addr:full']).trim()) {
    return String(tags['addr:full']).trim();
  }

  const streetPart = [tags['addr:housenumber'], tags['addr:street']]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' ');

  const city = String(
    tags['addr:city'] || tags['addr:town'] || tags['addr:village'] || tags['addr:municipality'] || ''
  ).trim();

  const parts = [
    String(tags['addr:housename'] || '').trim(),
    streetPart,
    String(tags['addr:suburb'] || '').trim(),
    city,
    String(tags['addr:postcode'] || '').trim(),
  ].filter(Boolean);

  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * Derive a normalized category label from OSM element tags.
 * @param {Record<string, string>} tags
 * @param {string | null} defaultCategory
 * @returns {string | null}
 */
function inferOsmCategory(tags, defaultCategory) {
  if (tags.animal_shelter && tags.animal_shelter !== 'no') {
    return 'animal_shelter';
  }
  const priorityKeys = ['amenity', 'shop', 'office', 'craft', 'healthcare', 'tourism', 'leisure'];
  for (const key of priorityKeys) {
    const rawVal = tags[key];
    if (!rawVal || rawVal === 'yes' || rawVal === 'no') continue;
    const firstVal = String(rawVal).split(';')[0].trim().toLowerCase();
    if (!firstVal) continue;
    if (Object.prototype.hasOwnProperty.call(TAG_VALUE_TO_CATEGORY, firstVal)) {
      return TAG_VALUE_TO_CATEGORY[firstVal];
    }
    return firstVal;
  }
  return defaultCategory || null;
}

/**
 * Convert a raw Overpass element into a normalized `Place` object.
 * Preserves full website paths and captures `contact:*` / `addr:*` tags.
 *
 * @param {Record<string, any>} el
 * @param {string | null} [defaultCategory=null]
 * @returns {Place}
 */
export function osmElementToPlace(el, defaultCategory = null) {
  const tags = el && typeof el.tags === 'object' && el.tags !== null ? el.tags : {};
  const sourceId = `${el.type}/${el.id}`;
  const name = String(
    tags.name || tags['name:en'] || tags.official_name || tags.short_name || ''
  ).trim() || null;

  const website = extractOsmWebsite(tags);
  const host = website ? (hostOf(website) || null) : null;

  const rawLat = el.lat ?? el.center?.lat ?? null;
  const rawLon = el.lon ?? el.center?.lon ?? null;
  const lat = rawLat !== null && Number.isFinite(Number(rawLat)) ? Number(rawLat) : null;
  const lon = rawLon !== null && Number.isFinite(Number(rawLon)) ? Number(rawLon) : null;

  const city = String(
    tags['addr:city'] || tags['addr:town'] || tags['addr:village'] || tags['addr:municipality'] || ''
  ).trim() || null;

  const region = String(
    tags['addr:state'] || tags['addr:county'] || tags['addr:province'] || tags['addr:district'] || ''
  ).trim() || null;

  const postcode = String(tags['addr:postcode'] || '').trim() || null;
  const country = String(tags['addr:country'] || '').trim().toUpperCase() || null;

  return {
    id: `osm:${sourceId}`,
    source: 'osm',
    source_id: sourceId,
    name,
    category: inferOsmCategory(tags, defaultCategory),
    website,
    host,
    address: formatOsmAddress(tags),
    city,
    region,
    postcode,
    country,
    lat,
    lon,
    osm_contacts: {
      email: extractOsmEmail(tags),
      phone: extractOsmPhone(tags),
      instagram: normalizeOsmSocial(tags['contact:instagram'] || tags.instagram, 'instagram'),
      facebook: normalizeOsmSocial(tags['contact:facebook'] || tags.facebook, 'facebook'),
    },
    raw: { ...tags },
  };
}

/**
 * Execute an Overpass QL query across multiple public mirrors with polite retry/backoff
 * on transient 429/502/503/504 load-shedding responses.
 *
 * @param {string} overpassQuery
 * @param {{
 *   userAgent?: string,
 *   fetchImpl?: typeof fetch,
 *   endpoints?: ReadonlyArray<string>,
 *   attempts?: number,
 *   retryDelayMs?: number,
 *   timeoutMs?: number,
 *   log?: (msg: string) => void,
 * }} [options]
 * @returns {Promise<{ elements: Array<Record<string, any>> }>}
 */
async function executeOverpassQuery(overpassQuery, options = {}) {
  const {
    userAgent = DEFAULT_USER_AGENT,
    fetchImpl = fetch,
    endpoints = OVERPASS_ENDPOINTS,
    attempts = 3,
    retryDelayMs = 2000,
    timeoutMs = 120000,
    log = () => {},
  } = options;

  let lastErr = null;

  for (let round = 0; round < attempts; round++) {
    for (const endpoint of endpoints) {
      let hostLabel = endpoint;
      try {
        hostLabel = new URL(endpoint).host;
      } catch {
        // keep full endpoint label
      }

      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'User-Agent': userAgent,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: new URLSearchParams({ data: overpassQuery }).toString(),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok) {
          const json = await res.json();
          if (!json || !Array.isArray(json.elements)) {
            throw new Error(`Overpass mirror ${hostLabel} returned unexpected payload without elements array`);
          }
          return json;
        }

        const statusErr = new Error(`Overpass mirror ${hostLabel} returned HTTP ${res.status}`);
        // HTTP 400 indicates a malformed query rather than transient overload; fail fast.
        if (res.status === 400) {
          throw statusErr;
        }

        lastErr = statusErr;
        if (RETRYABLE_OVERPASS_STATUS.has(res.status)) {
          log(`osm: ${hostLabel} busy (HTTP ${res.status}), failing over to next mirror`);
        } else {
          log(`osm: ${hostLabel} returned HTTP ${res.status}`);
        }
      } catch (err) {
        if (err?.message?.includes('HTTP 400')) {
          throw err;
        }
        lastErr = err;
        log(`osm: ${hostLabel} failed (${err?.message || String(err)})`);
      }
    }

    if (round < attempts - 1) {
      const delay = retryDelayMs * (round + 1);
      if (delay > 0) {
        log(`osm: all Overpass mirrors busy, waiting ${delay}ms before retry round ${round + 2}/${attempts}`);
        await sleep(delay);
      }
    }
  }

  throw lastErr || new Error('All Overpass mirrors failed');
}

/**
 * Discover businesses or organizations worldwide using OpenStreetMap (Nominatim + Overpass API).
 *
 * @param {{
 *   query: string | ReadonlyArray<OsmTagFilter>,
 *   inPlace?: string,
 *   bbox?: [number, number, number, number] | string,
 *   limit?: number,
 *   nameRegex?: string | null,
 *   timeoutSec?: number,
 *   userAgent?: string,
 *   fetchImpl?: typeof fetch,
 *   cache?: DiskCache | false | null,
 *   endpoints?: ReadonlyArray<string>,
 *   attempts?: number,
 *   retryDelayMs?: number,
 *   log?: (msg: string) => void,
 * }} options
 * @returns {Promise<{ area: OsmArea, places: Place[], rawCount: number }>}
 */
export async function discoverOsm(options = {}) {
  const {
    query,
    inPlace,
    bbox,
    limit = 0,
    nameRegex = null,
    timeoutSec = 90,
    userAgent = DEFAULT_USER_AGENT,
    fetchImpl = fetch,
    cache,
    endpoints = OVERPASS_ENDPOINTS,
    attempts = 3,
    retryDelayMs = 2000,
    log = () => {},
  } = options;

  if (!query) {
    throw new Error('discoverOsm requires a query (preset name or OSM key=value filter)');
  }

  const filters = parseOsmQuery(query);
  const singlePreset = typeof query === 'string' && !query.includes(',') && !query.includes('=') && !query.includes('~')
    ? resolvePresetName(query)
    : null;
  const defaultCategory = singlePreset && singlePreset !== 'all_businesses' ? singlePreset : null;

  /** @type {OsmArea} */
  let area;
  if (bbox !== undefined && bbox !== null) {
    const parsedBbox = parseDirectBbox(bbox);
    if (!parsedBbox) {
      throw new Error(`Invalid bbox: expected [south, west, north, east] or "south,west,north,east", got ${String(bbox)}`);
    }
    area = {
      displayName: `bbox(${parsedBbox.join(',')})`,
      osmType: null,
      osmId: null,
      areaId: null,
      bbox: parsedBbox,
      countryCode: null,
    };
  } else if (inPlace) {
    area = await resolveArea(inPlace, { userAgent, fetchImpl, cache });
  } else {
    throw new Error('discoverOsm requires either inPlace (e.g. "Berlin, Germany") or bbox');
  }

  const overpassQuery = buildOverpassQuery({
    filters,
    areaId: area.areaId,
    bbox: area.bbox,
    nameRegex,
    timeoutSec,
  });

  const activeCache = cache !== undefined
    ? (cache || null)
    : (fetchImpl === fetch ? new DiskCache() : null);

  let payload = null;
  if (activeCache && typeof activeCache.get === 'function') {
    const cached = activeCache.get('osm-overpass', overpassQuery);
    if (cached && Array.isArray(cached.elements)) {
      payload = cached;
      log(`osm: loaded ${cached.elements.length} cached elements for ${area.displayName}`);
    }
  }

  if (!payload) {
    log(`osm: querying Overpass for ${area.displayName}`);
    payload = await executeOverpassQuery(overpassQuery, {
      userAgent,
      fetchImpl,
      endpoints,
      attempts,
      retryDelayMs,
      timeoutMs: Math.max(30000, (Number(timeoutSec) || 90) * 1000 + 30000),
      log,
    });
    if (activeCache && typeof activeCache.set === 'function') {
      activeCache.set('osm-overpass', overpassQuery, payload);
    }
  }

  const elements = Array.isArray(payload.elements) ? payload.elements : [];
  const seenIds = new Set();
  /** @type {Place[]} */
  const places = [];

  for (const el of elements) {
    if (!el || !el.type || el.id === undefined || el.id === null) continue;
    const place = osmElementToPlace(el, defaultCategory);
    if (seenIds.has(place.id)) continue;
    seenIds.add(place.id);

    // Filter out unnamed elements unless they carry a usable website URL.
    if (!place.name && !place.website) continue;

    if (!place.country && area.countryCode) {
      place.country = area.countryCode;
    }

    places.push(place);
    if (limit > 0 && places.length >= limit) break;
  }

  return {
    area,
    places,
    rawCount: elements.length,
  };
}
