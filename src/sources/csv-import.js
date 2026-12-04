import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hostOf, normalizeUrl } from '../core/util.js';

/**
 * @typedef {import('./osm.js').Place} Place
 */

const FIELD_ALIASES = Object.freeze({
  id: ['id', 'place_id', 'placeid', 'uid'],
  source: ['source'],
  source_id: ['source_id', 'sourceid', 'external_id', 'externalid', 'osm_id', 'osmid', 'company_number', 'companynumber'],
  name: [
    'name', 'company', 'company_name', 'companyname', 'organization', 'organisation',
    'org', 'org_name', 'business', 'business_name', 'title', 'shelter', 'shelter_name',
  ],
  website: ['website', 'url', 'domain', 'homepage', 'home_page', 'web', 'site', 'site_url', 'link'],
  category: ['category', 'type', 'industry', 'niche', 'sector', 'profession', 'tag'],
  address: ['address', 'full_address', 'street_address', 'street', 'location'],
  city: ['city', 'town', 'locality', 'municipality', 'post_town', 'posttown'],
  region: ['region', 'state', 'county', 'province', 'prefecture'],
  postcode: ['postcode', 'post_code', 'zip', 'zipcode', 'zip_code', 'postal_code', 'postalcode'],
  country: ['country', 'country_code', 'countrycode', 'nation'],
  lat: ['lat', 'latitude'],
  lon: ['lon', 'lng', 'longitude'],
  email: ['email', 'e_mail', 'contact_email', 'mail'],
  phone: ['phone', 'telephone', 'tel', 'phone_number', 'contact_phone', 'mobile'],
  instagram: ['instagram', 'ig', 'instagram_url', 'instagram_handle', 'contact_instagram'],
  facebook: ['facebook', 'fb', 'facebook_url', 'contact_facebook'],
});

/**
 * Strip a leading UTF-8 BOM (`\uFEFF`) if present.
 * @param {string} text
 * @returns {string}
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Parse raw CSV text into an array of string arrays using an RFC-4180 state machine.
 * Handles quoted fields, escaped `""`, embedded commas, embedded newlines, CRLF/LF, and UTF-8 BOM.
 * @param {string} text
 * @param {string} [delimiter=',']
 * @returns {string[][]}
 */
function parseCsvRows(text, delimiter = ',') {
  const input = stripBom(String(text ?? ''));
  if (!input) return [];

  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let field = '';
  let inQuotes = false;
  let quoteJustClosed = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          quoteJustClosed = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field === '' && !quoteJustClosed) {
      inQuotes = true;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      quoteJustClosed = false;
      continue;
    }

    if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      quoteJustClosed = false;
      continue;
    }

    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      quoteJustClosed = false;
      continue;
    }

    field += ch;
    quoteJustClosed = false;
  }

  if (field.length > 0 || row.length > 0 || quoteJustClosed) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

/**
 * Parse a single CSV line into an array of field values.
 * Handles quoted fields, escaped `""`, and embedded delimiters.
 *
 * @param {string} line
 * @param {string} [delimiter=',']
 * @returns {string[]}
 */
export function parseCsvLine(line, delimiter = ',') {
  const clean = stripBom(String(line ?? '')).replace(/\r?\n$/, '');
  if (!clean) return [];
  const rows = parseCsvRows(clean, delimiter);
  return rows[0] || [];
}

/**
 * Parse a full CSV document into an array of header-keyed record objects.
 * Supports UTF-8 BOM, CRLF/LF, quoted fields, escaped `""`, and embedded commas/newlines.
 *
 * @param {string} text
 * @param {{ delimiter?: string }} [options]
 * @returns {Array<Record<string, string>>}
 */
export function parseCsv(text, options = {}) {
  const delimiter = options.delimiter || ',';
  const rows = parseCsvRows(text, delimiter);
  if (rows.length === 0) return [];

  let headerIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.some((cell) => cell.trim() !== '')) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return [];

  const headers = rows[headerIdx].map((h) => h.trim());
  /** @type {Array<Record<string, string>>} */
  const records = [];

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.every((cell) => cell.trim() === '')) continue;

    /** @type {Record<string, string>} */
    const rec = {};
    for (let col = 0; col < headers.length; col++) {
      const header = headers[col];
      if (!header) continue;
      rec[header] = r[col] !== undefined ? r[col] : '';
    }
    records.push(rec);
  }

  return records;
}

/**
 * Normalize a column or object key for flexible alias matching.
 * @param {string} key
 * @returns {string}
 */
function normalizeKeyName(key) {
  return String(key || '')
    .trim()
    .toLowerCase()
    .replace(/[\s.-]+/g, '_');
}

/**
 * Pick the first non-empty string value from a raw record matching any alias list.
 * @param {Map<string, any>} lookup
 * @param {readonly string[]} aliases
 * @returns {string | null}
 */
function pickField(lookup, aliases) {
  for (const alias of aliases) {
    if (!lookup.has(alias)) continue;
    const val = lookup.get(alias);
    if (val === null || val === undefined) continue;
    const s = String(val).trim();
    if (s) return s;
  }
  return null;
}

/**
 * Parse a finite floating-point coordinate or return null.
 * @param {string | number | null | undefined} raw
 * @returns {number | null}
 */
function parseCoord(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalize an email string or return null.
 * @param {string | null} raw
 * @returns {string | null}
 */
function cleanEmail(raw) {
  if (!raw) return null;
  const cleaned = raw.replace(/^mailto:/i, '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned) ? cleaned : null;
}

/**
 * Normalize a social handle or URL into a clean URL if present.
 * @param {string | null} raw
 * @param {'instagram' | 'facebook'} platform
 * @returns {string | null}
 */
function cleanSocial(raw, platform) {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s) || /^(www\.)?(instagram\.com|facebook\.com|fb\.com)\//i.test(s)) {
    return normalizeUrl(s);
  }
  const handle = s.replace(/^@+/, '').replace(/^\/+|\/+$/g, '').trim();
  if (!handle || /\s/.test(handle)) return null;
  const host = platform === 'instagram' ? 'www.instagram.com' : 'www.facebook.com';
  return `https://${host}/${handle}`;
}

/**
 * Compute a deterministic short seed identifier from stable place fields.
 * @param {string} prefix
 * @param {string} fingerprint
 * @returns {string}
 */
function deterministicId(prefix, fingerprint) {
  const hash = crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 12);
  return `${prefix}:${hash}`;
}

/**
 * Normalize a plain object record (from CSV, JSON, or JSONL) into a `Place` object.
 * Returns `null` if the record has neither a usable name nor a website.
 *
 * @param {Record<string, any>} rawRecord
 * @param {string} defaultSource
 * @returns {Place | null}
 */
function recordToPlace(rawRecord, defaultSource) {
  if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
    return null;
  }

  /** @type {Map<string, any>} */
  const lookup = new Map();
  for (const [k, v] of Object.entries(rawRecord)) {
    const normKey = normalizeKeyName(k);
    if (normKey && !lookup.has(normKey)) {
      lookup.set(normKey, v);
    }
  }

  const rawWebsite = pickField(lookup, FIELD_ALIASES.website);
  const website = normalizeUrl(rawWebsite);
  const host = website ? (hostOf(website) || null) : null;

  const rawName = pickField(lookup, FIELD_ALIASES.name);
  const name = rawName || host || null;

  if (!name && !website) {
    return null;
  }

  const nestedContacts = rawRecord.osm_contacts && typeof rawRecord.osm_contacts === 'object'
    ? rawRecord.osm_contacts
    : {};

  const email = cleanEmail(pickField(lookup, FIELD_ALIASES.email) || nestedContacts.email || null);
  const rawPhone = pickField(lookup, FIELD_ALIASES.phone) || nestedContacts.phone || null;
  const phone = rawPhone ? String(rawPhone).replace(/^tel:/i, '').trim() || null : null;
  const instagram = cleanSocial(
    pickField(lookup, FIELD_ALIASES.instagram) || nestedContacts.instagram || null,
    'instagram'
  );
  const facebook = cleanSocial(
    pickField(lookup, FIELD_ALIASES.facebook) || nestedContacts.facebook || null,
    'facebook'
  );

  const source = pickField(lookup, FIELD_ALIASES.source) || defaultSource;
  const explicitId = pickField(lookup, FIELD_ALIASES.id);
  const explicitSourceId = pickField(lookup, FIELD_ALIASES.source_id);

  const city = pickField(lookup, FIELD_ALIASES.city);
  const region = pickField(lookup, FIELD_ALIASES.region);
  const postcode = pickField(lookup, FIELD_ALIASES.postcode);
  const countryRaw = pickField(lookup, FIELD_ALIASES.country);
  const country = countryRaw ? (countryRaw.length === 2 ? countryRaw.toUpperCase() : countryRaw) : null;
  const address = pickField(lookup, FIELD_ALIASES.address);
  const category = pickField(lookup, FIELD_ALIASES.category);

  const fingerprint = [
    source,
    website || '',
    (name || '').toLowerCase(),
    (postcode || '').toLowerCase(),
    (city || '').toLowerCase(),
  ].join('|');

  const sourceId = explicitSourceId || explicitId || crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 12);
  const id = explicitId || deterministicId(source, fingerprint);

  return {
    id,
    source,
    source_id: sourceId,
    name,
    category,
    website,
    host,
    address,
    city,
    region,
    postcode,
    country,
    lat: parseCoord(pickField(lookup, FIELD_ALIASES.lat)),
    lon: parseCoord(pickField(lookup, FIELD_ALIASES.lon)),
    email,
    phone,
    osm_contacts: {
      email,
      phone,
      instagram,
      facebook,
    },
    raw: { ...rawRecord },
  };
}

/**
 * Convert a single URL string into a normalized `Place` object.
 * @param {string} rawUrl
 * @param {string} source
 * @returns {Place | null}
 */
function urlStringToPlace(rawUrl, source) {
  const website = normalizeUrl(rawUrl);
  if (!website) return null;
  const host = hostOf(website) || null;
  const hash = crypto.createHash('sha256').update(`${source}|${website}`).digest('hex').slice(0, 12);
  return {
    id: `${source}:${hash}`,
    source,
    source_id: hash,
    name: host,
    category: null,
    website,
    host,
    address: null,
    city: null,
    region: null,
    postcode: null,
    country: null,
    lat: null,
    lon: null,
    email: null,
    phone: null,
    osm_contacts: {
      email: null,
      phone: null,
      instagram: null,
      facebook: null,
    },
    raw: { url: rawUrl.trim() },
  };
}

/**
 * Deduplicate an array of Places by `place.id`, preserving first-seen order.
 * @param {Array<Place | null>} places
 * @returns {Place[]}
 */
function dedupePlaces(places) {
  const seen = new Set();
  /** @type {Place[]} */
  const out = [];
  for (const place of places) {
    if (!place || seen.has(place.id)) continue;
    seen.add(place.id);
    out.push(place);
  }
  return out;
}

/**
 * Import seed URLs or business/organization records from a local `.txt`, `.csv`, `.jsonl`/`.ndjson`,
 * or `.json` file into normalized `Place` objects ready for `KrwlStore.upsertPlaces(...)`.
 *
 * Supported formats:
 * - `.txt`: one URL per line (`#` comments and blank lines ignored)
 * - `.csv`: flexible column mapping (`name`/`company`/`organization`/`title`, `website`/`url`/`domain`/`homepage`, etc.)
 * - `.jsonl` / `.ndjson`: newline-delimited JSON objects or URL strings
 * - `.json`: array of objects/URLs (or `{ places | items | records | data | urls }`)
 *
 * @param {string} filePath
 * @returns {Place[]}
 */
export function importSeedsFromFile(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('importSeedsFromFile requires a file path');
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`Seed file not found: ${filePath}`);
  }

  const rawText = stripBom(fs.readFileSync(filePath, 'utf8'));
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.txt') {
    /** @type {Array<Place | null>} */
    const places = [];
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      places.push(urlStringToPlace(trimmed, 'txt'));
    }
    return dedupePlaces(places);
  }

  if (ext === '.csv') {
    const rows = parseCsv(rawText);
    return dedupePlaces(rows.map((row) => recordToPlace(row, 'csv')));
  }

  if (ext === '.jsonl' || ext === '.ndjson') {
    /** @type {Array<Place | null>} */
    const places = [];
    const lines = rawText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Invalid JSON on line ${i + 1} of ${filePath}: ${err?.message || String(err)}`);
      }
      if (typeof parsed === 'string') {
        places.push(urlStringToPlace(parsed, 'jsonl'));
      } else if (parsed && typeof parsed === 'object') {
        places.push(recordToPlace(parsed, 'jsonl'));
      }
    }
    return dedupePlaces(places);
  }

  if (ext === '.json') {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`Invalid JSON in ${filePath}: ${err?.message || String(err)}`);
    }

    let items;
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const key = ['places', 'items', 'records', 'data', 'urls'].find((k) => Array.isArray(parsed[k]));
      if (!key) {
        throw new Error(`JSON seed file ${filePath} must be an array or contain a places/items/records/data/urls array`);
      }
      items = parsed[key];
    } else {
      throw new Error(`Unsupported JSON seed structure in ${filePath}`);
    }

    const places = items.map((item) =>
      typeof item === 'string' ? urlStringToPlace(item, 'json') : recordToPlace(item, 'json')
    );
    return dedupePlaces(places);
  }

  throw new Error(`Unsupported seed file extension "${ext || '(none)'}" for ${filePath}. Expected .txt, .csv, .jsonl, .ndjson, or .json.`);
}
