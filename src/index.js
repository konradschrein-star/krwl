/**
 * Public programmatic API for krwl.
 */

export * from './core/util.js';
export { DiskCache } from './core/cache.js';
export { parseRobotsTxt, isPathAllowed, RobotsCache } from './core/robots.js';
export { Fetcher, looksLikeJsShell, looksBlocked } from './core/fetcher.js';
export { parseSitemapXml, scoreSubpageUrl, discoverSitemapUrls, rankCandidateSubpages } from './core/sitemap.js';
export { decodeEntities, htmlToText, extractMeta, extractLinks } from './core/html.js';
export { extractSocials, extractInstagramHandle, normalizeSocialUrl } from './core/socials.js';
export { extractEmails, extractPhones } from './core/contacts.js';
export { extractJsonLd, extractStructured } from './core/structured.js';
export { enrichSite, buildSeedEnrichment, extractSeedContactHints } from './core/enrich.js';
export { KrwlStore } from './core/store.js';

export {
  OSM_PRESETS,
  OSM_PRESET_ALIASES,
  parseOsmQuery,
  resolveArea,
  buildOverpassQuery,
  osmElementToPlace,
  discoverOsm,
} from './sources/osm.js';
export { parseCsvLine, parseCsv, importSeedsFromFile } from './sources/csv-import.js';
export {
  searchCompaniesHouse,
  parseCompaniesHouseCsvRow,
  CompaniesHouseKeyMissing,
  SIC_CATEGORIES,
} from './sources/companies-house.js';

export { classifyNameArtefact, isParkedOrPlaceholder, assessRecordQuality } from './hygiene/quality.js';
export { normalizeOrgName, dedupePlaces, SHARED_PLATFORM_HOSTS } from './hygiene/dedupe.js';
export { EXPORT_COLUMNS, csvEscape, flattenPlaceForExport, exportPlaces } from './hygiene/export.js';
export { runCli } from './cli/commands.js';
