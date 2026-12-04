import fs from 'node:fs';
import path from 'node:path';
import { CLI_VERSION, intFlag, parseArgv, renderHelp } from './args.js';
import { DiskCache } from '../core/cache.js';
import { Fetcher } from '../core/fetcher.js';
import { KrwlStore } from '../core/store.js';
import { buildSeedEnrichment, enrichSite } from '../core/enrich.js';
import { discoverOsm, OSM_PRESETS } from '../sources/osm.js';
import { importSeedsFromFile } from '../sources/csv-import.js';
import { searchCompaniesHouse } from '../sources/companies-house.js';
import { dedupePlaces } from '../hygiene/dedupe.js';
import { exportPlaces } from '../hygiene/export.js';
import { DEFAULT_USER_AGENT, getEnv, mapPool } from '../core/util.js';

/**
 * Create a Fetcher configured from CLI flags and environment variables.
 * @param {Record<string, any>} flags
 * @param {{ cacheDir?: string, log?: (msg: string) => void }} [opts]
 */
function buildFetcher(flags, opts = {}) {
  const noCache = flags.cache === false || flags['no-cache'] === true;
  const cache = new DiskCache({
    dir: opts.cacheDir || path.join(process.cwd(), '.krwl', 'cache'),
    enabled: !noCache,
  });

  const proxyRaw = String(flags.proxies || getEnv('PROXY_LIST', ''));
  const proxies = proxyRaw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

  return new Fetcher({
    userAgent: String(flags['user-agent'] || getEnv('KRWL_USER_AGENT', DEFAULT_USER_AGENT)),
    hostDelayMs: intFlag(flags.delay, intFlag(getEnv('KRWL_HOST_DELAY_MS', '1500'), 1500)),
    timeoutMs: intFlag(flags.timeout, intFlag(getEnv('KRWL_TIMEOUT_MS', '20000'), 20000)),
    respectRobots: flags.robots !== false && flags['no-robots'] !== true,
    allowBrowser: Boolean(flags.browser),
    allowFirecrawl: Boolean(flags.firecrawl),
    firecrawlApiKey: getEnv('FIRECRAWL_API_KEY', ''),
    proxies,
    cache,
    log: opts.log || (() => {}),
  });
}

/**
 * Attach seed-level enrichment (e.g. OSM contact:instagram / contact:email) to newly discovered places
 * that have no website so their contacts are still exported cleanly.
 * @param {KrwlStore} store
 * @param {Array<Record<string, any>>} places
 */
function seedContactsWithoutWebsite(store, places) {
  for (const place of places) {
    if (place.website) continue;
    const seedEnrichment = buildSeedEnrichment(place);
    if (!seedEnrichment) continue;
    const stored = store.getPlace(place.id);
    if (stored && !stored.enrichment) {
      store.saveEnrichment(place.id, {
        status: 'no_website',
        enrichment: seedEnrichment,
      });
    }
  }
}

/**
 * Run the CLI with the provided argv (without node & script path).
 * @param {readonly string[]} argv
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void }} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv, io = {}) {
  const out = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const err = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const { command, positional, flags } = parseArgv(argv);
  const quiet = Boolean(flags.quiet);
  const log = quiet ? () => {} : (msg) => err(msg);

  if (flags.version || command === 'version') {
    out(`krwl ${CLI_VERSION}`);
    return 0;
  }

  if (!command || flags.help || command === 'help') {
    out(renderHelp());
    return 0;
  }

  const dbPath = String(flags.db || path.join(process.cwd(), '.krwl', 'krwl.db'));

  try {
    if (command === 'inspect') {
      const targetUrl = positional[0] || String(flags.url || '');
      if (!targetUrl) {
        err('Usage: krwl inspect <url> [--subpages N] [--browser] [--json]');
        return 1;
      }

      const fetcher = buildFetcher(flags, { log });
      try {
        const result = await enrichSite(targetUrl, {
          fetcher,
          maxSubpages: intFlag(flags.subpages, 4),
          defaultCountry: String(flags.country || ''),
          fresh: Boolean(flags.fresh),
          log,
        });

        if (flags.json) {
          out(JSON.stringify(result, null, 2));
        } else {
          const e = result.enrichment || {};
          out(`URL:        ${result.finalUrl || result.url}`);
          out(`Status:     ${result.status}${result.error ? ` (${result.error})` : ''}`);
          out(`Name:       ${result.name || '-'}`);
          out(`Instagram:  ${e.instagram_handle ? `@${e.instagram_handle} (${e.instagram_url})` : '-'}`);
          out(`Emails:     ${(e.emails || []).join(', ') || '-'}`);
          out(`Phones:     ${(e.phones || []).join(', ') || '-'}`);
          const otherSocials = Object.entries(e.socials || {})
            .filter(([k, v]) => k !== 'instagram' && Array.isArray(v) && v.length > 0)
            .map(([k, v]) => `${k}: ${v[0]}`);
          out(`Socials:    ${otherSocials.join(' | ') || '-'}`);
          out(`Address:    ${result.address || '-'}`);
          out(`Pages:      ${e.pages_crawled || 0} crawled (quality: ${e.quality_score ?? 0}/100)`);
        }
        return result.status === 'failed' ? 1 : 0;
      } finally {
        await fetcher.close();
      }
    }

    if (command === 'discover') {
      const query = String(flags.query || positional[0] || '');
      const inPlace = flags.in ? String(flags.in) : '';
      const bbox = flags.bbox ? String(flags.bbox) : '';
      if (!query || (!inPlace && !bbox)) {
        err(
          `Usage: krwl discover --query <preset|key=value> --in "<City, Country>" [--limit N] [--db path]\n` +
            `Presets: ${Object.keys(OSM_PRESETS).join(', ')}`,
        );
        return 1;
      }

      const noCache = flags.cache === false || flags['no-cache'] === true;
      const cache = new DiskCache({ enabled: !noCache });
      const res = await discoverOsm({
        query,
        inPlace: inPlace || undefined,
        bbox: bbox || undefined,
        limit: intFlag(flags.limit, 0),
        userAgent: String(flags['user-agent'] || getEnv('KRWL_USER_AGENT', DEFAULT_USER_AGENT)),
        cache,
        log,
      });

      const store = new KrwlStore(dbPath);
      try {
        const stats = store.upsertPlaces(res.places);
        seedContactsWithoutWebsite(store, res.places);
        if (flags.json) {
          out(JSON.stringify({ area: res.area, discovered: res.places.length, ...stats, dbPath }, null, 2));
        } else {
          out(`Area:       ${res.area.displayName}`);
          out(`Discovered: ${res.places.length} places (${stats.inserted} new, ${stats.updated} updated)`);
          out(`With site:  ${res.places.filter((p) => p.website).length}`);
          out(`Stored in:  ${dbPath}`);
        }
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === 'import') {
      const filePath = positional[0] || String(flags.file || '');
      if (!filePath) {
        err('Usage: krwl import <file.txt|file.csv|file.jsonl|file.json> [--db path]');
        return 1;
      }
      const places = importSeedsFromFile(filePath);
      const store = new KrwlStore(dbPath);
      try {
        const stats = store.upsertPlaces(places);
        seedContactsWithoutWebsite(store, places);
        if (flags.json) {
          out(JSON.stringify({ filePath, imported: places.length, ...stats, dbPath }, null, 2));
        } else {
          out(`Imported:   ${places.length} seeds from ${filePath} (${stats.inserted} new, ${stats.updated} updated)`);
          out(`Stored in:  ${dbPath}`);
        }
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === 'companies-house') {
      const sic = flags.sic ? String(flags.sic).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const query = flags.query ? String(flags.query) : positional[0] || '';
      const places = await searchCompaniesHouse({
        query: query || undefined,
        sicCodes: sic.length ? sic : undefined,
        maxResults: intFlag(flags.limit, 100),
        apiKey: getEnv('COMPANIES_HOUSE_API_KEY', ''),
        log,
      });
      const store = new KrwlStore(dbPath);
      try {
        const stats = store.upsertPlaces(places);
        out(`Companies House: ${places.length} companies (${stats.inserted} new, ${stats.updated} updated) -> ${dbPath}`);
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === 'enrich') {
      const store = new KrwlStore(dbPath);
      const fetcher = buildFetcher(flags, { log });
      try {
        const limit = intFlag(flags.limit, 0);
        const concurrency = intFlag(flags.concurrency, 4);
        const maxSubpages = intFlag(flags.subpages, 4);
        const retryFailed = Boolean(flags['retry-failed']);
        const fresh = Boolean(flags.fresh);

        const pending = store.listPending({ limit, retryFailed });
        if (!pending.length) {
          out(`No pending places with websites in ${dbPath}.`);
          return 0;
        }

        log(`Enriching ${pending.length} places (concurrency=${concurrency}, maxSubpages=${maxSubpages})...`);
        const summary = await enrichPendingPlaces({
          store,
          fetcher,
          places: pending,
          concurrency,
          maxSubpages,
          fresh,
          log,
        });

        if (flags.json) {
          out(JSON.stringify({ dbPath, ...summary }, null, 2));
        } else {
          out(
            `Done: ${summary.enriched} enriched, ${summary.blocked} blocked, ${summary.failed} failed ` +
              `(Instagram: ${summary.withInstagram}, Email: ${summary.withEmail}, Phone: ${summary.withPhone})`,
          );
        }
      } finally {
        await fetcher.close();
        store.close();
      }
      return 0;
    }

    if (command === 'export') {
      const store = new KrwlStore(dbPath);
      try {
        const format = String(flags.format || inferFormatFromPath(flags.out) || 'csv').toLowerCase();
        const outPath = flags.out ? String(flags.out) : undefined;
        const doDedupe = flags.dedupe !== false && flags['no-dedupe'] !== true;

        let places = store.listPlaces({
          status: flags.status ? String(flags.status) : undefined,
          hasInstagram: flags['has-instagram'] ? true : undefined,
          hasEmail: flags['has-email'] ? true : undefined,
          hasPhone: flags['has-phone'] ? true : undefined,
          category: flags.category ? String(flags.category) : undefined,
          country: flags.country ? String(flags.country) : undefined,
          limit: intFlag(flags.limit, 0) || undefined,
        });

        let mergedCount = 0;
        if (doDedupe && places.length > 1) {
          const deduped = dedupePlaces(places);
          places = deduped.unique;
          mergedCount = deduped.mergedCount;
        }

        const res = exportPlaces(places, {
          format,
          outPath,
          suppressions: store,
          bom: Boolean(flags.bom),
        });

        if (outPath) {
          out(`Exported ${res.count} records (${format.toUpperCase()}, ${mergedCount} duplicates merged) -> ${outPath}`);
        } else {
          out(res.content || '');
        }
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === 'run') {
      /** @type {Record<string, any>} */
      let profile = {};
      if (flags.profile) {
        const profilePath = path.resolve(String(flags.profile));
        profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
      }

      const query = String(flags.query || positional[0] || profile.osm?.preset || profile.osm?.query || '');
      const inPlace = String(flags.in || profile.osm?.in || '');
      const bbox = String(flags.bbox || profile.osm?.bbox || '');
      const seedFile = flags.file ? String(flags.file) : profile.import?.file || '';
      const limit = intFlag(flags.limit, intFlag(profile.limit, 0));
      const concurrency = intFlag(flags.concurrency, intFlag(profile.enrich?.concurrency, 4));
      const maxSubpages = intFlag(flags.subpages, intFlag(profile.enrich?.maxSubpages, 4));
      const outPath = String(flags.out || profile.export?.out || 'out/krwl-export.csv');
      const format = String(flags.format || profile.export?.format || inferFormatFromPath(outPath) || 'csv');
      const runDbPath = String(flags.db || profile.db || dbPath);

      if (!seedFile && (!query || (!inPlace && !bbox))) {
        err(
          'Usage: krwl run --query <preset|key=value> --in "<City, Country>" [--limit N] [--out out/results.csv]\n' +
            '   or: krwl run --profile examples/dog-shelters.json\n' +
            '   or: krwl run --file examples/urls.txt --out out/results.csv',
        );
        return 1;
      }

      const store = new KrwlStore(runDbPath);
      const fetcher = buildFetcher(
        {
          ...flags,
          delay: flags.delay ?? profile.enrich?.hostDelayMs,
        },
        { log },
      );

      try {
        let discoveredPlaces = [];
        if (seedFile) {
          log(`Importing seeds from ${seedFile}...`);
          discoveredPlaces = importSeedsFromFile(seedFile);
          if (limit > 0) discoveredPlaces = discoveredPlaces.slice(0, limit);
        } else {
          log(`Discovering "${query}" in "${inPlace || bbox}" via OpenStreetMap...`);
          const noCache = flags.cache === false || flags['no-cache'] === true;
          const cache = new DiskCache({ enabled: !noCache });
          const res = await discoverOsm({
            query,
            inPlace: inPlace || undefined,
            bbox: bbox || undefined,
            limit,
            userAgent: String(flags['user-agent'] || getEnv('KRWL_USER_AGENT', DEFAULT_USER_AGENT)),
            cache,
            log,
          });
          log(`Found ${res.places.length} places in ${res.area.displayName}.`);
          discoveredPlaces = res.places;
        }

        store.upsertPlaces(discoveredPlaces);
        seedContactsWithoutWebsite(store, discoveredPlaces);

        const pending = store.listPending({
          limit: limit > 0 ? limit : 0,
          retryFailed: Boolean(flags['retry-failed']),
        });
        log(`Enriching ${pending.length} websites (concurrency=${concurrency}, maxSubpages=${maxSubpages})...`);

        const enrichSummary = await enrichPendingPlaces({
          store,
          fetcher,
          places: pending,
          concurrency,
          maxSubpages,
          fresh: Boolean(flags.fresh),
          log,
        });

        let allPlaces = store.listPlaces({
          hasInstagram: flags['has-instagram'] ? true : undefined,
          hasEmail: flags['has-email'] ? true : undefined,
          hasPhone: flags['has-phone'] ? true : undefined,
        });
        const doDedupe = flags.dedupe !== false && flags['no-dedupe'] !== true;
        let mergedCount = 0;
        if (doDedupe && allPlaces.length > 1) {
          const deduped = dedupePlaces(allPlaces);
          allPlaces = deduped.unique;
          mergedCount = deduped.mergedCount;
        }

        const exported = exportPlaces(allPlaces, {
          format,
          outPath,
          suppressions: store,
          bom: Boolean(flags.bom),
        });

        if (flags.json) {
          out(
            JSON.stringify(
              {
                dbPath: runDbPath,
                discovered: discoveredPlaces.length,
                ...enrichSummary,
                mergedDuplicates: mergedCount,
                exportedCount: exported.count,
                outPath,
              },
              null,
              2,
            ),
          );
        } else {
          out(`Discovered: ${discoveredPlaces.length} places`);
          out(
            `Enriched:   ${enrichSummary.enriched} ok, ${enrichSummary.blocked} blocked, ${enrichSummary.failed} failed`,
          );
          out(
            `Coverage:   Instagram=${enrichSummary.withInstagram}, Email=${enrichSummary.withEmail}, Phone=${enrichSummary.withPhone}`,
          );
          out(`Exported:   ${exported.count} rows (${mergedCount} dupes merged) -> ${outPath}`);
        }
      } finally {
        await fetcher.close();
        store.close();
      }
      return 0;
    }

    if (command === 'stats') {
      const store = new KrwlStore(dbPath);
      try {
        const s = store.stats();
        if (flags.json) {
          out(JSON.stringify({ dbPath, ...s }, null, 2));
        } else {
          out(`Database:       ${dbPath}`);
          out(`Total places:   ${s.total}`);
          out(`With website:   ${s.withWebsite}`);
          out(`With Instagram: ${s.withInstagram}`);
          out(`With email:     ${s.withEmail}`);
          out(`With phone:     ${s.withPhone}`);
          out(`Any social:     ${s.withAnySocial}`);
          out(`Suppressions:   ${s.suppressions}`);
          const statuses = Object.entries(s.byStatus || {})
            .map(([k, v]) => `${k}=${v}`)
            .join(', ');
          if (statuses) out(`By status:      ${statuses}`);
        }
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === 'suppress') {
      const action = positional[0] || 'list';
      const store = new KrwlStore(dbPath);
      try {
        if (action === 'add') {
          const kind = positional[1];
          const value = positional[2];
          const reason = String(flags.reason || positional.slice(3).join(' ') || 'manual');
          if (!kind || !value) {
            err('Usage: krwl suppress add <email|domain|phone> <value> [--reason "..."] [--db path]');
            return 1;
          }
          store.addSuppression(/** @type {any} */ (kind), value, reason);
          out(`Suppressed ${kind}: ${value}`);
          return 0;
        }
        const rows = store.listSuppressions();
        if (flags.json) {
          out(JSON.stringify(rows, null, 2));
        } else if (!rows.length) {
          out('No suppressions recorded.');
        } else {
          for (const r of rows) {
            out(`${r.kind}\t${r.value}\t${r.reason || ''}`);
          }
        }
      } finally {
        store.close();
      }
      return 0;
    }

    err(`Unknown command: "${command}". Run "krwl --help" for usage.`);
    return 1;
  } catch (error) {
    err(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/**
 * Enrich a list of pending places concurrently and persist results into KrwlStore.
 * @param {{
 *   store: KrwlStore,
 *   fetcher: Fetcher,
 *   places: Array<Record<string, any>>,
 *   concurrency: number,
 *   maxSubpages: number,
 *   fresh: boolean,
 *   log: (msg: string) => void,
 * }} opts
 */
async function enrichPendingPlaces({ store, fetcher, places, concurrency, maxSubpages, fresh, log }) {
  let enriched = 0;
  let blocked = 0;
  let failed = 0;
  let withInstagram = 0;
  let withEmail = 0;
  let withPhone = 0;
  let done = 0;

  await mapPool(places, concurrency, async (place) => {
    const res = await enrichSite(place.website, {
      fetcher,
      maxSubpages,
      defaultCountry: place.country || '',
      seedPlace: place,
      fresh,
      log: () => {},
    });

    store.saveEnrichment(place.id, {
      status: res.status,
      enrichment: res.enrichment,
      name: res.name || undefined,
      address: res.address || undefined,
      city: res.city || undefined,
      region: res.region || undefined,
      postcode: res.postcode || undefined,
      country: res.country || undefined,
      error: res.error,
    });

    done++;
    if (res.status === 'enriched') enriched++;
    else if (res.status === 'blocked') blocked++;
    else failed++;

    if (res.enrichment?.instagram_handle) withInstagram++;
    if (res.enrichment?.emails?.length) withEmail++;
    if (res.enrichment?.phones?.length) withPhone++;

    const label = place.name || place.host || place.website;
    const igTag = res.enrichment?.instagram_handle ? ` @${res.enrichment.instagram_handle}` : '';
    const emailCount = res.enrichment?.emails?.length || 0;
    log(`[${done}/${places.length}] ${res.status.padEnd(8)} ${label}${igTag} (${emailCount} emails)`);
  });

  return { enriched, blocked, failed, withInstagram, withEmail, withPhone };
}

/**
 * Infer export format from file extension when `--format` is omitted.
 * @param {unknown} outPath
 * @returns {string | null}
 */
function inferFormatFromPath(outPath) {
  if (!outPath || typeof outPath !== 'string') return null;
  const ext = path.extname(outPath).toLowerCase();
  if (ext === '.jsonl' || ext === '.ndjson') return 'jsonl';
  if (ext === '.json') return 'json';
  if (ext === '.csv') return 'csv';
  return null;
}
