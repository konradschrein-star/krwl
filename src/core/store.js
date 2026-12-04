import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  normalizeUrl,
  nowIso,
  registrableHost,
  safeJsonParse,
  slugify,
  uniqStrings,
} from './util.js';

/**
 * @typedef {'pending' | 'enriched' | 'no_website' | 'blocked' | 'failed'} PlaceStatus
 * @typedef {'email' | 'domain' | 'phone'} SuppressionKind
 *
 * @typedef {Object} EnrichmentData
 * @property {string | null} [instagram_handle]
 * @property {string | null} [instagram_url]
 * @property {string[]} [instagram_handles]
 * @property {Record<string, string | string[]>} [socials]
 * @property {string[]} [emails]
 * @property {string[]} [phones]
 * @property {string | null} [description]
 * @property {number} [pages_crawled]
 * @property {any} [provenance]
 * @property {string[]} [quality_flags]
 * @property {number} [quality_score]
 *
 * @typedef {Object} PlaceRecord
 * @property {string} id
 * @property {string} source
 * @property {string | null} source_id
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
 * @property {any} raw
 * @property {PlaceStatus} status
 * @property {EnrichmentData | null} enrichment
 * @property {string | null} error
 * @property {string} discovered_at
 * @property {string | null} enriched_at
 * @property {string} updated_at
 *
 * @typedef {Object} SuppressionRecord
 * @property {SuppressionKind} kind
 * @property {string} value
 * @property {string} reason
 * @property {string} created_at
 *
 * @typedef {Object} StoreStats
 * @property {number} total
 * @property {Record<string, number>} byStatus
 * @property {number} withWebsite
 * @property {number} withInstagram
 * @property {number} withEmail
 * @property {number} withPhone
 * @property {number} withAnySocial
 * @property {number} suppressions
 */

const VALID_STATUSES = new Set(['pending', 'enriched', 'no_website', 'blocked', 'failed']);
const VALID_SUPPRESSION_KINDS = new Set(['email', 'domain', 'phone']);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS places (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_id TEXT,
  name TEXT,
  category TEXT,
  website TEXT,
  host TEXT,
  address TEXT,
  city TEXT,
  region TEXT,
  postcode TEXT,
  country TEXT,
  lat REAL,
  lon REAL,
  raw_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  enrichment_json TEXT,
  error TEXT,
  discovered_at TEXT NOT NULL,
  enriched_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_places_host ON places(host);
CREATE INDEX IF NOT EXISTS idx_places_status ON places(status);
CREATE INDEX IF NOT EXISTS idx_places_source ON places(source);
CREATE INDEX IF NOT EXISTS idx_places_category ON places(category);
CREATE INDEX IF NOT EXISTS idx_places_country ON places(country);

CREATE TABLE IF NOT EXISTS suppressions (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, value)
);
`;

/**
 * Clean a nullable string field to trimmed string or null.
 * @param {any} value
 * @returns {string | null}
 */
function cleanText(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s : null;
}

/**
 * Clean a coordinate field to a finite number or null.
 * @param {any} value
 * @returns {number | null}
 */
function cleanCoord(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Validate and clean a website URL, preserving explicit http(s) URLs without
 * altering trailing slashes while normalizing bare domains like `example.org`.
 * @param {any} value
 * @returns {string | null}
 */
function cleanWebsite(value) {
  const s = cleanText(value);
  if (!s) return null;
  const norm = normalizeUrl(s);
  if (!norm) return null;
  if (/^https?:\/\//i.test(s)) {
    return s.replace(/#.*$/, '');
  }
  return norm;
}

/**
 * Normalize a suppression value according to its kind.
 * @param {SuppressionKind} kind
 * @param {string} value
 * @returns {string}
 */
function normalizeSuppressionValue(kind, value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (kind === 'email') {
    return raw.toLowerCase();
  }
  if (kind === 'domain') {
    const cleaned = raw.toLowerCase();
    if (/^https?:\/\//i.test(cleaned) || cleaned.includes('/')) {
      const host = registrableHost(cleaned);
      if (host) return host;
    }
    return cleaned.replace(/^www\./, '').replace(/\/.*$/, '');
  }
  if (kind === 'phone') {
    const hasPlus = raw.startsWith('+');
    const digits = raw.replace(/[^\d]/g, '');
    if (!digits) return raw.toLowerCase();
    return hasPlus ? `+${digits}` : digits;
  }
  return raw.toLowerCase();
}

/**
 * Extract channel presence flags from a parsed enrichment object.
 * @param {EnrichmentData | null} enrichment
 * @returns {{ hasInstagram: boolean, hasEmail: boolean, hasPhone: boolean, hasAnySocial: boolean }}
 */
function analyzeEnrichmentChannels(enrichment) {
  if (!enrichment || typeof enrichment !== 'object') {
    return { hasInstagram: false, hasEmail: false, hasPhone: false, hasAnySocial: false };
  }
  const socials = enrichment.socials && typeof enrichment.socials === 'object' ? enrichment.socials : {};

  const socialEntryPresent = (val) => {
    if (typeof val === 'string') return val.trim().length > 0;
    if (Array.isArray(val)) return val.some((item) => typeof item === 'string' && item.trim().length > 0);
    return false;
  };

  const hasInstagram = Boolean(
    cleanText(enrichment.instagram_handle) ||
      cleanText(enrichment.instagram_url) ||
      socialEntryPresent(socials.instagram),
  );

  const hasEmail =
    Array.isArray(enrichment.emails) &&
    enrichment.emails.some((e) =>
      typeof e === 'string'
        ? e.trim().length > 0
        : Boolean(e && typeof e === 'object' && cleanText(e.email || e.value)),
    );

  const hasPhone =
    Array.isArray(enrichment.phones) &&
    enrichment.phones.some((p) =>
      typeof p === 'string'
        ? p.trim().length > 0
        : Boolean(p && typeof p === 'object' && cleanText(p.phone || p.value)),
    );

  let hasAnySocial = hasInstagram;
  if (!hasAnySocial) {
    for (const val of Object.values(socials)) {
      if (socialEntryPresent(val)) {
        hasAnySocial = true;
        break;
      }
    }
  }

  return { hasInstagram, hasEmail, hasPhone, hasAnySocial };
}

/**
 * Derive a deterministic natural key when a place record omits `id`.
 * @param {Record<string, any>} place
 * @param {string} source
 * @param {string | null} sourceId
 * @param {string | null} host
 * @returns {string}
 */
function derivePlaceId(place, source, sourceId, host) {
  const explicit = cleanText(place.id);
  if (explicit) return explicit;
  if (sourceId) return `${source}:${sourceId}`;
  if (host) return `${source}:${host}`;
  const nameSlug = slugify(place.name || '');
  if (nameSlug) {
    const pcSlug = slugify(place.postcode || '');
    return pcSlug ? `${source}:${nameSlug}:${pcSlug}` : `${source}:${nameSlug}`;
  }
  throw new Error('Cannot upsert place without id, source_id, website, or name');
}

/**
 * Convert a raw SQLite row into a clean plain JS PlaceRecord object.
 * @param {Record<string, any> | undefined} row
 * @returns {PlaceRecord | null}
 */
function hydrateRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    source: String(row.source),
    source_id: row.source_id ?? null,
    name: row.name ?? null,
    category: row.category ?? null,
    website: row.website ?? null,
    host: row.host ?? null,
    address: row.address ?? null,
    city: row.city ?? null,
    region: row.region ?? null,
    postcode: row.postcode ?? null,
    country: row.country ?? null,
    lat: row.lat !== null && row.lat !== undefined ? Number(row.lat) : null,
    lon: row.lon !== null && row.lon !== undefined ? Number(row.lon) : null,
    raw: safeJsonParse(row.raw_json, null),
    status: /** @type {PlaceStatus} */ (row.status || 'pending'),
    enrichment: safeJsonParse(row.enrichment_json, null),
    error: row.error ?? null,
    discovered_at: String(row.discovered_at),
    enriched_at: row.enriched_at ?? null,
    updated_at: String(row.updated_at),
  };
}

/**
 * Serialize a raw payload or JSON string to JSON text or null.
 * @param {any} value
 * @returns {string | null}
 */
function serializeJsonField(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  return JSON.stringify(value);
}

/**
 * Zero-dependency SQLite persistence layer built on Node's built-in `node:sqlite`.
 * Supports resumable crawls, idempotent upserts, structured enrichment storage,
 * and outreach suppression lists.
 */
export class KrwlStore {
  /** @type {boolean} */
  #closed = false;

  /** @type {number} */
  #txDepth = 0;

  /**
   * @param {string} [dbPath='.krwl/krwl.db']
   */
  constructor(dbPath = '.krwl/krwl.db') {
    this.dbPath = dbPath;
    const isMemory =
      dbPath === ':memory:' || dbPath === '' || String(dbPath).startsWith('file::memory:');
    if (!isMemory) {
      const parentDir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(parentDir, { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA_SQL);

    this.#stmtGetPlace = this.db.prepare('SELECT * FROM places WHERE id = ?');
    this.#stmtInsertPlace = this.db.prepare(`
      INSERT INTO places (
        id, source, source_id, name, category, website, host,
        address, city, region, postcode, country, lat, lon,
        raw_json, status, enrichment_json, error,
        discovered_at, enriched_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#stmtUpdatePlace = this.db.prepare(`
      UPDATE places SET
        source = ?,
        source_id = ?,
        name = ?,
        category = ?,
        website = ?,
        host = ?,
        address = ?,
        city = ?,
        region = ?,
        postcode = ?,
        country = ?,
        lat = ?,
        lon = ?,
        raw_json = ?,
        status = ?,
        enrichment_json = ?,
        error = ?,
        enriched_at = ?,
        updated_at = ?
      WHERE id = ?
    `);
    this.#stmtUpsertSuppression = this.db.prepare(`
      INSERT INTO suppressions (kind, value, reason, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, value) DO UPDATE SET reason = excluded.reason
    `);
    this.#stmtCheckSuppression = this.db.prepare(
      'SELECT 1 AS found FROM suppressions WHERE kind = ? AND value = ? LIMIT 1',
    );
    this.#stmtListSuppressions = this.db.prepare(
      'SELECT kind, value, reason, created_at FROM suppressions ORDER BY kind ASC, value ASC',
    );
    this.#stmtCountSuppressions = this.db.prepare('SELECT COUNT(*) AS count FROM suppressions');
  }

  /** @type {import('node:sqlite').StatementSync} */
  #stmtGetPlace;
  /** @type {import('node:sqlite').StatementSync} */
  #stmtInsertPlace;
  /** @type {import('node:sqlite').StatementSync} */
  #stmtUpdatePlace;
  /** @type {import('node:sqlite').StatementSync} */
  #stmtUpsertSuppression;
  /** @type {import('node:sqlite').StatementSync} */
  #stmtCheckSuppression;
  /** @type {import('node:sqlite').StatementSync} */
  #stmtListSuppressions;
  /** @type {import('node:sqlite').StatementSync} */
  #stmtCountSuppressions;

  /**
   * Run a synchronous callback inside a SQLite transaction (or nested savepoint).
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  #transaction(fn) {
    const isOuter = this.#txDepth === 0;
    const spName = `krwl_sp_${this.#txDepth}`;
    this.#txDepth++;
    this.db.exec(isOuter ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${spName}`);
    try {
      const result = fn();
      this.db.exec(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${spName}`);
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this.#txDepth--;
    }
  }

  /**
   * Insert or cleanly merge a discovered place without wiping existing enrichment
   * unless `options.reset` (or `place.reset`) is true.
   *
   * @param {Record<string, any>} place
   * @param {{ reset?: boolean }} [options]
   * @returns {{ id: string, inserted: boolean }}
   */
  upsertPlace(place, options = {}) {
    if (!place || typeof place !== 'object') {
      throw new Error('upsertPlace requires a place object');
    }

    const website = cleanWebsite(place.website);
    const source = cleanText(place.source) || (website ? 'url' : 'manual');
    const sourceId = cleanText(place.source_id);
    const derivedHost = cleanText(place.host)
      ? registrableHost(place.host) || String(place.host).trim().toLowerCase()
      : registrableHost(website) || null;
    const id = derivePlaceId(place, source, sourceId, derivedHost);

    const now = nowIso();
    const existing = this.#stmtGetPlace.get(id);
    const explicitStatus = cleanText(place.status);
    if (explicitStatus && !VALID_STATUSES.has(explicitStatus)) {
      throw new Error(`Invalid place status: ${explicitStatus}`);
    }

    const incomingRawJson =
      place.raw_json !== undefined
        ? serializeJsonField(place.raw_json)
        : place.raw !== undefined
          ? serializeJsonField(place.raw)
          : undefined;

    const incomingEnrichmentJson =
      place.enrichment_json !== undefined
        ? serializeJsonField(place.enrichment_json)
        : place.enrichment !== undefined
          ? serializeJsonField(place.enrichment)
          : undefined;

    if (!existing) {
      const status = explicitStatus || (website ? 'pending' : 'no_website');
      const discoveredAt = cleanText(place.discovered_at) || now;
      const enrichedAt =
        cleanText(place.enriched_at) || (status === 'enriched' ? now : null);
      this.#stmtInsertPlace.run(
        id,
        source,
        sourceId,
        cleanText(place.name),
        cleanText(place.category),
        website,
        derivedHost,
        cleanText(place.address),
        cleanText(place.city),
        cleanText(place.region),
        cleanText(place.postcode),
        cleanText(place.country),
        cleanCoord(place.lat),
        cleanCoord(place.lon),
        incomingRawJson ?? null,
        status,
        incomingEnrichmentJson ?? null,
        cleanText(place.error),
        discoveredAt,
        enrichedAt,
        now,
      );
      return { id, inserted: true };
    }

    const shouldReset = Boolean(options.reset || place.reset);
    const mergedWebsite = website ?? (existing.website ?? null);
    const mergedHost = derivedHost ?? (existing.host ?? null);

    let mergedRawJson = existing.raw_json ?? null;
    if (incomingRawJson !== undefined) {
      const existingRawObj = safeJsonParse(existing.raw_json, null);
      const incomingRawObj = safeJsonParse(incomingRawJson, null);
      if (
        existingRawObj &&
        incomingRawObj &&
        typeof existingRawObj === 'object' &&
        !Array.isArray(existingRawObj) &&
        typeof incomingRawObj === 'object' &&
        !Array.isArray(incomingRawObj)
      ) {
        mergedRawJson = JSON.stringify({ ...existingRawObj, ...incomingRawObj });
      } else {
        mergedRawJson = incomingRawJson;
      }
    }

    let nextStatus = /** @type {string} */ (existing.status || 'pending');
    let nextEnrichmentJson = existing.enrichment_json ?? null;
    let nextEnrichedAt = existing.enriched_at ?? null;
    let nextError = existing.error ?? null;

    if (shouldReset) {
      nextStatus = explicitStatus || (mergedWebsite ? 'pending' : 'no_website');
      nextEnrichmentJson = incomingEnrichmentJson ?? null;
      nextEnrichedAt = nextStatus === 'enriched' ? now : null;
      nextError = cleanText(place.error);
    } else {
      if (incomingEnrichmentJson !== undefined) {
        nextEnrichmentJson = incomingEnrichmentJson;
      }
      if (explicitStatus) {
        nextStatus = explicitStatus;
      } else if (nextStatus === 'no_website' && mergedWebsite) {
        nextStatus = 'pending';
      }
      if (place.enriched_at !== undefined) {
        nextEnrichedAt = cleanText(place.enriched_at);
      } else if (explicitStatus === 'enriched' && !nextEnrichedAt) {
        nextEnrichedAt = now;
      }
      if (place.error !== undefined) {
        nextError = cleanText(place.error);
      }
    }

    this.#stmtUpdatePlace.run(
      cleanText(place.source) || String(existing.source),
      sourceId ?? (existing.source_id ?? null),
      cleanText(place.name) ?? (existing.name ?? null),
      cleanText(place.category) ?? (existing.category ?? null),
      mergedWebsite,
      mergedHost,
      cleanText(place.address) ?? (existing.address ?? null),
      cleanText(place.city) ?? (existing.city ?? null),
      cleanText(place.region) ?? (existing.region ?? null),
      cleanText(place.postcode) ?? (existing.postcode ?? null),
      cleanText(place.country) ?? (existing.country ?? null),
      cleanCoord(place.lat) ?? (existing.lat !== null && existing.lat !== undefined ? Number(existing.lat) : null),
      cleanCoord(place.lon) ?? (existing.lon !== null && existing.lon !== undefined ? Number(existing.lon) : null),
      mergedRawJson,
      nextStatus,
      nextEnrichmentJson,
      nextError,
      nextEnrichedAt,
      now,
      id,
    );

    return { id, inserted: false };
  }

  /**
   * Bulk upsert places inside a single SQLite transaction.
   *
   * @param {Iterable<Record<string, any>>} places
   * @param {{ reset?: boolean }} [options]
   * @returns {{ total: number, inserted: number, updated: number }}
   */
  upsertPlaces(places, options = {}) {
    const list = Array.from(places || []);
    return this.#transaction(() => {
      let inserted = 0;
      let updated = 0;
      for (const place of list) {
        const res = this.upsertPlace(place, options);
        if (res.inserted) inserted++;
        else updated++;
      }
      return { total: list.length, inserted, updated };
    });
  }

  /**
   * Fetch a single place by ID.
   *
   * @param {string} id
   * @returns {PlaceRecord | null}
   */
  getPlace(id) {
    const key = cleanText(id);
    if (!key) return null;
    return hydrateRow(this.#stmtGetPlace.get(key));
  }

  /**
   * List places that have a website and still need enrichment (or retry).
   *
   * @param {{ limit?: number, retryFailed?: boolean }} [options]
   * @returns {PlaceRecord[]}
   */
  listPending({ limit = 0, retryFailed = false } = {}) {
    const statuses = retryFailed ? ['pending', 'failed', 'blocked'] : ['pending'];
    const placeholders = statuses.map(() => '?').join(', ');
    const params = [...statuses];
    let sql = `
      SELECT * FROM places
      WHERE website IS NOT NULL AND TRIM(website) != ''
        AND status IN (${placeholders})
      ORDER BY
        CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
        discovered_at ASC,
        rowid ASC
    `;
    const numericLimit = Number(limit);
    if (Number.isFinite(numericLimit) && numericLimit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.floor(numericLimit));
    }
    const rows = this.db.prepare(sql).all(...params);
    return rows.map((row) => /** @type {PlaceRecord} */ (hydrateRow(row)));
  }

  /**
   * Persist enrichment results for an existing place.
   * Fills missing metadata fields without clobbering existing OSM coordinates
   * or existing names.
   *
   * @param {string} id
   * @param {{
   *   status?: PlaceStatus,
   *   enrichment?: EnrichmentData | null,
   *   name?: string | null,
   *   address?: string | null,
   *   city?: string | null,
   *   region?: string | null,
   *   postcode?: string | null,
   *   country?: string | null,
   *   error?: string | null,
   * }} [payload]
   * @returns {PlaceRecord}
   */
  saveEnrichment(
    id,
    { status, enrichment, name, address, city, region, postcode, country, error } = {},
  ) {
    const key = cleanText(id);
    if (!key) throw new Error('saveEnrichment requires a non-empty place id');
    const existing = this.#stmtGetPlace.get(key);
    if (!existing) {
      throw new Error(`Place not found: ${key}`);
    }

    const nextStatus = cleanText(status) || (cleanText(error) ? 'failed' : 'enriched');
    if (!VALID_STATUSES.has(nextStatus)) {
      throw new Error(`Invalid place status: ${nextStatus}`);
    }

    const now = nowIso();
    const nextEnrichmentJson =
      enrichment !== undefined
        ? serializeJsonField(enrichment)
        : (existing.enrichment_json ?? null);

    // Fill missing metadata without clobbering existing values or coordinates.
    const nextName = cleanText(existing.name) || cleanText(name) || null;
    const nextAddress = cleanText(existing.address) || cleanText(address) || null;
    const nextCity = cleanText(existing.city) || cleanText(city) || null;
    const nextRegion = cleanText(existing.region) || cleanText(region) || null;
    const nextPostcode = cleanText(existing.postcode) || cleanText(postcode) || null;
    const nextCountry = cleanText(existing.country) || cleanText(country) || null;

    const nextError =
      error !== undefined
        ? cleanText(error)
        : nextStatus === 'enriched'
          ? null
          : (existing.error ?? null);

    const nextEnrichedAt =
      nextStatus === 'enriched' || enrichment !== undefined
        ? now
        : (existing.enriched_at ?? null);

    this.#stmtUpdatePlace.run(
      String(existing.source),
      existing.source_id ?? null,
      nextName,
      existing.category ?? null,
      existing.website ?? null,
      existing.host ?? null,
      nextAddress,
      nextCity,
      nextRegion,
      nextPostcode,
      nextCountry,
      existing.lat !== null && existing.lat !== undefined ? Number(existing.lat) : null,
      existing.lon !== null && existing.lon !== undefined ? Number(existing.lon) : null,
      existing.raw_json ?? null,
      nextStatus,
      nextEnrichmentJson,
      nextError,
      nextEnrichedAt,
      now,
      key,
    );

    return /** @type {PlaceRecord} */ (this.getPlace(key));
  }

  /**
   * Query places with optional column and enrichment-channel filters.
   *
   * @param {{
   *   status?: PlaceStatus | PlaceStatus[],
   *   hasInstagram?: boolean,
   *   hasEmail?: boolean,
   *   hasPhone?: boolean,
   *   category?: string,
   *   country?: string,
   *   limit?: number,
   * }} [filters]
   * @returns {PlaceRecord[]}
   */
  listPlaces({ status, hasInstagram, hasEmail, hasPhone, category, country, limit } = {}) {
    /** @type {string[]} */
    const clauses = [];
    /** @type {Array<string | number>} */
    const params = [];

    if (status !== undefined && status !== null && status !== '') {
      const list = Array.isArray(status) ? uniqStrings(status) : [String(status).trim()];
      if (list.length > 0) {
        clauses.push(`status IN (${list.map(() => '?').join(', ')})`);
        params.push(...list);
      }
    }

    const cleanCategory = cleanText(category);
    if (cleanCategory) {
      clauses.push('LOWER(category) = LOWER(?)');
      params.push(cleanCategory);
    }

    const cleanCountry = cleanText(country);
    if (cleanCountry) {
      clauses.push('LOWER(country) = LOWER(?)');
      params.push(cleanCountry);
    }

    const needsChannelFilter =
      hasInstagram !== undefined || hasEmail !== undefined || hasPhone !== undefined;

    let sql = 'SELECT * FROM places';
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(' AND ')}`;
    }
    sql += ' ORDER BY discovered_at ASC, rowid ASC';

    const numericLimit = Number(limit);
    const hasLimit = Number.isFinite(numericLimit) && numericLimit > 0;
    if (hasLimit && !needsChannelFilter) {
      sql += ' LIMIT ?';
      params.push(Math.floor(numericLimit));
    }

    const rows = this.db.prepare(sql).all(...params);
    let places = rows.map((row) => /** @type {PlaceRecord} */ (hydrateRow(row)));

    if (needsChannelFilter) {
      places = places.filter((place) => {
        const ch = analyzeEnrichmentChannels(place.enrichment);
        if (hasInstagram !== undefined && ch.hasInstagram !== Boolean(hasInstagram)) return false;
        if (hasEmail !== undefined && ch.hasEmail !== Boolean(hasEmail)) return false;
        if (hasPhone !== undefined && ch.hasPhone !== Boolean(hasPhone)) return false;
        return true;
      });
      if (hasLimit) {
        places = places.slice(0, Math.floor(numericLimit));
      }
    }

    return places;
  }

  /**
   * Add or update an outreach suppression entry (`email`, `domain`, or `phone`).
   *
   * @param {SuppressionKind} kind
   * @param {string} value
   * @param {string} [reason='']
   * @returns {SuppressionRecord}
   */
  addSuppression(kind, value, reason = '') {
    const cleanKind = /** @type {SuppressionKind} */ (String(kind || '').trim().toLowerCase());
    if (!VALID_SUPPRESSION_KINDS.has(cleanKind)) {
      throw new Error(`Invalid suppression kind: ${kind} (expected email, domain, or phone)`);
    }
    const normalized = normalizeSuppressionValue(cleanKind, value);
    if (!normalized) {
      throw new Error(`Suppression value cannot be empty for kind=${cleanKind}`);
    }
    const createdAt = nowIso();
    const cleanReason = String(reason ?? '').trim();
    this.#stmtUpsertSuppression.run(cleanKind, normalized, cleanReason, createdAt);
    return {
      kind: cleanKind,
      value: normalized,
      reason: cleanReason,
      created_at: createdAt,
    };
  }

  /**
   * Check whether a given email, domain, or phone is suppressed.
   *
   * @param {SuppressionKind} kind
   * @param {string} value
   * @returns {boolean}
   */
  isSuppressed(kind, value) {
    const cleanKind = /** @type {SuppressionKind} */ (String(kind || '').trim().toLowerCase());
    if (!VALID_SUPPRESSION_KINDS.has(cleanKind)) return false;
    const normalized = normalizeSuppressionValue(cleanKind, value);
    if (!normalized) return false;

    if (this.#stmtCheckSuppression.get(cleanKind, normalized)) {
      return true;
    }

    if (cleanKind === 'domain') {
      const reg = registrableHost(normalized);
      if (reg && reg !== normalized && this.#stmtCheckSuppression.get('domain', reg)) {
        return true;
      }
    }

    if (cleanKind === 'phone') {
      const digitsOnly = normalized.replace(/^\+/, '');
      if (digitsOnly !== normalized && this.#stmtCheckSuppression.get('phone', digitsOnly)) {
        return true;
      }
      if (!normalized.startsWith('+') && this.#stmtCheckSuppression.get('phone', `+${digitsOnly}`)) {
        return true;
      }
    }

    return false;
  }

  /**
   * List all suppression entries.
   *
   * @returns {SuppressionRecord[]}
   */
  listSuppressions() {
    const rows = this.#stmtListSuppressions.all();
    return rows.map((row) => ({
      kind: /** @type {SuppressionKind} */ (String(row.kind)),
      value: String(row.value),
      reason: String(row.reason ?? ''),
      created_at: String(row.created_at),
    }));
  }

  /**
   * Compute aggregate coverage and pipeline metrics across the store.
   *
   * @returns {StoreStats}
   */
  stats() {
    const rows = this.db
      .prepare('SELECT status, website, enrichment_json FROM places')
      .all();

    /** @type {Record<string, number>} */
    const byStatus = {
      pending: 0,
      enriched: 0,
      no_website: 0,
      blocked: 0,
      failed: 0,
    };

    let withWebsite = 0;
    let withInstagram = 0;
    let withEmail = 0;
    let withPhone = 0;
    let withAnySocial = 0;

    for (const row of rows) {
      const st = String(row.status || 'pending');
      byStatus[st] = (byStatus[st] || 0) + 1;

      if (cleanText(row.website)) withWebsite++;

      const enrichment = safeJsonParse(row.enrichment_json, null);
      const ch = analyzeEnrichmentChannels(enrichment);
      if (ch.hasInstagram) withInstagram++;
      if (ch.hasEmail) withEmail++;
      if (ch.hasPhone) withPhone++;
      if (ch.hasAnySocial) withAnySocial++;
    }

    const supRow = this.#stmtCountSuppressions.get();
    const suppressions = supRow ? Number(supRow.count) : 0;

    return {
      total: rows.length,
      byStatus,
      withWebsite,
      withInstagram,
      withEmail,
      withPhone,
      withAnySocial,
      suppressions,
    };
  }

  /**
   * Close the underlying SQLite connection (idempotent).
   */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.db.close();
  }
}
