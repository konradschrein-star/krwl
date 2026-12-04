import { DEFAULT_USER_AGENT, getEnv, sleep } from '../core/util.js';

/**
 * @typedef {import('./osm.js').Place} Place
 */

export const COMPANIES_HOUSE_API_BASE = 'https://api.company-information.service.gov.uk';
export const COMPANIES_HOUSE_ADVANCED_SEARCH_URL = `${COMPANIES_HOUSE_API_BASE}/advanced-search/companies`;
export const COMPANIES_HOUSE_BULK_URL = 'https://download.companieshouse.gov.uk/en_output.html';

/**
 * General-purpose UK SIC 2007 code -> normalized category mapping.
 * Unmapped codes fall back to their SIC description text (bulk CSV) or code.
 * @type {Record<string, string>}
 */
export const SIC_CATEGORIES = Object.freeze({
  '41100': 'construction',
  '41201': 'construction',
  '41202': 'construction',
  '43210': 'electrician',
  '43220': 'plumber',
  '47730': 'pharmacy',
  '47760': 'pet_shop',
  '55100': 'hotel',
  '55209': 'hotel',
  '56101': 'restaurant',
  '56102': 'restaurant',
  '56103': 'restaurant',
  '56301': 'cafe',
  '56302': 'pub',
  '62012': 'software',
  '62020': 'it_consultancy',
  '62090': 'it_services',
  '64191': 'banking',
  '65110': 'insurance',
  '65120': 'insurance',
  '66220': 'insurance',
  '68209': 'real_estate',
  '68310': 'real_estate',
  '68320': 'real_estate',
  '69101': 'lawyer',
  '69102': 'lawyer',
  '69109': 'lawyer',
  '69201': 'accountant',
  '69202': 'accountant',
  '69203': 'accountant',
  '70210': 'marketing',
  '70221': 'consultancy',
  '70229': 'consultancy',
  '71111': 'architect',
  '71129': 'engineering',
  '75000': 'vet',
  '78109': 'recruitment',
  '78200': 'recruitment',
  '86210': 'doctor',
  '86220': 'doctor',
  '86230': 'dentist',
  '88990': 'charity',
  '93130': 'gym',
  '94990': 'charity',
  '96020': 'hairdresser',
  '96090': 'pet_services',
});

/**
 * Error thrown when `searchCompaniesHouse` is called without a Companies House API key.
 */
export class CompaniesHouseKeyMissing extends Error {
  constructor() {
    super(
      'COMPANIES_HOUSE_API_KEY is required for the Companies House REST API. ' +
      'Register a free REST API key at https://developer.company-information.service.gov.uk/ ' +
      'and pass `apiKey` or set COMPANIES_HOUSE_API_KEY in your environment/.env. ' +
      'For keyless offline access, use parseCompaniesHouseCsvRow() on the free monthly bulk CSV snapshot ' +
      `from ${COMPANIES_HOUSE_BULK_URL}.`
    );
    this.name = 'CompaniesHouseKeyMissing';
    this.code = 'COMPANIES_HOUSE_KEY_MISSING';
  }
}

/**
 * Parse a UK SIC entry such as `"69201 - Accounting and auditing activities"` or `"69201"`.
 * @param {string | null | undefined} raw
 * @returns {{ code: string, text: string | null } | null}
 */
function parseSicEntry(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || /^none\s+supplied$/i.test(trimmed)) return null;
  const match = /^(\d{4,5})\s*-\s*(.+)$/.exec(trimmed);
  if (match) {
    return { code: match[1], text: match[2].trim() || null };
  }
  if (/^\d{4,5}$/.test(trimmed)) {
    return { code: trimmed, text: null };
  }
  return null;
}

/**
 * Map parsed SIC entries to a human-readable category string.
 * @param {Array<{ code: string, text: string | null }>} parsedSics
 * @returns {string | null}
 */
function categoryFromParsedSics(parsedSics) {
  if (!parsedSics.length) return null;
  for (const sic of parsedSics) {
    if (Object.prototype.hasOwnProperty.call(SIC_CATEGORIES, sic.code)) {
      return SIC_CATEGORIES[sic.code];
    }
  }
  const withText = parsedSics.find((s) => s.text);
  if (withText && withText.text) return withText.text;
  return parsedSics[0].code;
}

/**
 * Normalize an array or comma-separated string of SIC codes into clean 4–5 digit strings.
 * @param {string | readonly string[] | null | undefined} sicCodes
 * @returns {string[]}
 */
function normalizeSicInput(sicCodes) {
  if (!sicCodes) return [];
  const rawList = Array.isArray(sicCodes) ? sicCodes : String(sicCodes).split(',');
  return rawList
    .map((s) => String(s || '').trim())
    .filter((s) => /^\d{4,5}$/.test(s));
}

/**
 * Map a Companies House Advanced Search API item to a normalized `Place`.
 * @param {Record<string, any>} item
 * @returns {Place | null}
 */
function apiItemToPlace(item) {
  if (!item || typeof item !== 'object') return null;
  const companyNumber = String(item.company_number || '').trim();
  const companyName = String(item.company_name || '').trim();
  if (!companyNumber || !companyName) return null;

  const addrObj = item.registered_office_address && typeof item.registered_office_address === 'object'
    ? item.registered_office_address
    : {};

  const city = String(addrObj.locality || '').trim() || null;
  const region = String(addrObj.region || '').trim() || null;
  const postcode = String(addrObj.postal_code || '').trim() || null;

  const addressParts = [
    addrObj.premises,
    addrObj.address_line_1,
    addrObj.address_line_2,
    city,
    region,
    postcode,
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  const parsedSics = Array.isArray(item.sic_codes)
    ? item.sic_codes.map(parseSicEntry).filter(Boolean)
    : [];

  return {
    id: `ch:${companyNumber}`,
    source: 'companies-house',
    source_id: companyNumber,
    name: companyName,
    category: categoryFromParsedSics(parsedSics),
    website: null,
    host: null,
    address: addressParts.length > 0 ? addressParts.join(', ') : null,
    city,
    region,
    postcode,
    country: 'GB',
    lat: null,
    lon: null,
    osm_contacts: {
      email: null,
      phone: null,
      instagram: null,
      facebook: null,
    },
    raw: { ...item },
  };
}

/**
 * Perform one paginated request against the Companies House Advanced Search API with defensive retries.
 * @param {string} url
 * @param {{
 *   authHeader: string,
 *   userAgent: string,
 *   fetchImpl: typeof fetch,
 *   timeoutMs: number,
 *   maxRetries: number,
 *   retryDelayMs: number,
 *   log: (msg: string) => void,
 * }} opts
 * @returns {Promise<{ status: number, json: Record<string, any> | null }>}
 */
async function fetchCompaniesHousePage(url, opts) {
  const { authHeader, userAgent, fetchImpl, timeoutMs, maxRetries, retryDelayMs, log } = opts;

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: authHeader,
          'User-Agent': userAgent,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastErr = new Error(`Companies House request failed: ${err?.message || String(err)}`);
      if (attempt < maxRetries) {
        const wait = retryDelayMs * (attempt + 1);
        log(`companies-house: network error (${err?.message || String(err)}), retrying in ${wait}ms`);
        if (wait > 0) await sleep(wait);
        continue;
      }
      throw lastErr;
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Companies House API rejected authentication (HTTP ${res.status}). Check COMPANIES_HOUSE_API_KEY.`
      );
    }

    if (res.status === 404) {
      return { status: 404, json: null };
    }

    if (res.status === 429) {
      lastErr = new Error('Companies House API rate limit exceeded (HTTP 429)');
      if (attempt < maxRetries) {
        const retryAfterSec = Number(res.headers?.get?.('retry-after'));
        const wait = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : Math.max(retryDelayMs * (attempt + 1), 1000);
        log(`companies-house: HTTP 429 rate limited, waiting ${wait}ms`);
        if (wait > 0) await sleep(wait);
        continue;
      }
      throw lastErr;
    }

    if (res.status >= 500) {
      lastErr = new Error(`Companies House API server error (HTTP ${res.status})`);
      if (attempt < maxRetries) {
        const wait = retryDelayMs * (attempt + 1);
        log(`companies-house: HTTP ${res.status}, retrying in ${wait}ms`);
        if (wait > 0) await sleep(wait);
        continue;
      }
      throw lastErr;
    }

    if (!res.ok) {
      throw new Error(`Companies House API returned HTTP ${res.status}`);
    }

    try {
      const json = await res.json();
      return { status: res.status, json };
    } catch (err) {
      throw new Error(`Companies House API returned invalid JSON: ${err?.message || String(err)}`);
    }
  }

  throw lastErr || new Error('Companies House API request failed');
}

/**
 * Search UK companies via the official Companies House Advanced Search API
 * (`https://api.company-information.service.gov.uk/advanced-search/companies`)
 * using HTTP Basic authentication (`apiKey + ":"`).
 *
 * Fails loudly with `CompaniesHouseKeyMissing` if no API key is provided or set in
 * `COMPANIES_HOUSE_API_KEY`.
 *
 * @param {{
 *   query?: string,
 *   sicCodes?: string | readonly string[],
 *   status?: string | null,
 *   location?: string,
 *   itemsPerPage?: number,
 *   maxResults?: number,
 *   apiKey?: string,
 *   userAgent?: string,
 *   fetchImpl?: typeof fetch,
 *   log?: (msg: string) => void,
 *   maxRetries?: number,
 *   retryDelayMs?: number,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<Place[]>}
 */
export async function searchCompaniesHouse(options = {}) {
  const {
    query = '',
    sicCodes = [],
    status = 'active',
    location = '',
    itemsPerPage = 100,
    maxResults = 200,
    apiKey,
    userAgent = DEFAULT_USER_AGENT,
    fetchImpl = fetch,
    log = () => {},
    maxRetries = 3,
    retryDelayMs = 1500,
    timeoutMs = 30000,
  } = options;

  const resolvedKey = String(apiKey ?? getEnv('COMPANIES_HOUSE_API_KEY')).trim();
  if (!resolvedKey) {
    throw new CompaniesHouseKeyMissing();
  }

  const normalizedSics = normalizeSicInput(sicCodes);
  const pageSize = Math.max(1, Math.min(5000, Math.floor(Number(itemsPerPage) || 100)));
  const cap = Math.max(1, Math.floor(Number(maxResults) || 200));
  const authHeader = `Basic ${Buffer.from(`${resolvedKey}:`).toString('base64')}`;

  /** @type {Place[]} */
  const places = [];
  const seenIds = new Set();
  let startIndex = 0;

  while (places.length < cap) {
    const remaining = cap - places.length;
    const reqSize = Math.min(pageSize, remaining);

    const params = new URLSearchParams();
    if (query && String(query).trim()) {
      params.set('company_name_includes', String(query).trim());
    }
    if (normalizedSics.length > 0) {
      params.set('sic_codes', normalizedSics.join(','));
    }
    if (status && String(status).trim() && String(status).trim().toLowerCase() !== 'all') {
      params.set('company_status', String(status).trim().toLowerCase());
    }
    if (location && String(location).trim()) {
      params.set('location', String(location).trim());
    }
    params.set('size', String(reqSize));
    params.set('start_index', String(startIndex));

    const url = `${COMPANIES_HOUSE_ADVANCED_SEARCH_URL}?${params.toString()}`;
    log(`companies-house: fetching start_index=${startIndex}, size=${reqSize}`);

    const { status: httpStatus, json } = await fetchCompaniesHousePage(url, {
      authHeader,
      userAgent,
      fetchImpl,
      timeoutMs,
      maxRetries,
      retryDelayMs,
      log,
    });

    if (httpStatus === 404 || !json) {
      break;
    }

    const items = Array.isArray(json.items) ? json.items : [];
    if (items.length === 0) {
      break;
    }

    for (const item of items) {
      const place = apiItemToPlace(item);
      if (!place || seenIds.has(place.id)) continue;
      seenIds.add(place.id);
      places.push(place);
      if (places.length >= cap) break;
    }

    startIndex += items.length;
    const totalHits = Number(json.hits);
    if (items.length < reqSize) break;
    if (Number.isFinite(totalHits) && startIndex >= totalHits) break;
  }

  return places;
}

/**
 * Parse a single row object from the free official monthly UK Companies House bulk CSV snapshot
 * (`BasicCompanyData-*.csv`) into a normalized `Place` object without needing an API key.
 *
 * Returns `null` if the row lacks `CompanyNumber` or `CompanyName`.
 *
 * @param {Record<string, string>} row
 * @returns {Place | null}
 */
export function parseCompaniesHouseCsvRow(row) {
  if (!row || typeof row !== 'object') return null;

  /** @type {Map<string, string>} */
  const cols = new Map();
  for (const [key, val] of Object.entries(row)) {
    cols.set(key.trim(), val === null || val === undefined ? '' : String(val).trim());
  }

  const get = (name) => cols.get(name) || '';

  const companyNumber = get('CompanyNumber');
  const companyName = get('CompanyName');
  if (!companyNumber || !companyName) return null;

  const parsedSics = [];
  for (let i = 1; i <= 4; i++) {
    const parsed = parseSicEntry(get(`SICCode.SicText_${i}`));
    if (parsed) parsedSics.push(parsed);
  }

  const careOf = get('RegAddress.CareOf');
  const poBox = get('RegAddress.POBox');
  const line1 = get('RegAddress.AddressLine1');
  const line2 = get('RegAddress.AddressLine2');
  const city = get('RegAddress.PostTown') || null;
  const region = get('RegAddress.County') || null;
  const postcode = get('RegAddress.PostCode') || null;

  const addressParts = [
    careOf ? `c/o ${careOf}` : '',
    poBox ? `PO Box ${poBox}` : '',
    line1,
    line2,
    city || '',
    region || '',
    postcode || '',
  ].filter(Boolean);

  return {
    id: `ch:${companyNumber}`,
    source: 'companies-house',
    source_id: companyNumber,
    name: companyName,
    category: categoryFromParsedSics(parsedSics),
    website: null,
    host: null,
    address: addressParts.length > 0 ? addressParts.join(', ') : null,
    city,
    region,
    postcode,
    country: 'GB',
    lat: null,
    lon: null,
    osm_contacts: {
      email: null,
      phone: null,
      instagram: null,
      facebook: null,
    },
    raw: {
      ...row,
      company_number: companyNumber,
      company_status: get('CompanyStatus') || null,
      company_category: get('CompanyCategory') || null,
      incorporation_date: get('IncorporationDate') || null,
      dissolution_date: get('DissolutionDate') || null,
      sic_codes: parsedSics.map((s) => s.code),
      sic_entries: parsedSics,
      uri: get('URI') || null,
    },
  };
}
