/**
 * Zero-dependency CLI argument parser and help renderer for krwl.
 */

export const CLI_VERSION = '0.1.0';

/**
 * Parse argv into positional args and normalized option flags.
 * Supports `--flag value`, `--flag=value`, `--boolean`, `--no-boolean`, and `-h`/`-v`/`-o`/`-n`/`-c`.
 * @param {readonly string[]} argv
 * @returns {{ command: string, positional: string[], flags: Record<string, string | boolean | string[]> }}
 */
export function parseArgv(argv) {
  const shortMap = {
    h: 'help',
    v: 'version',
    o: 'out',
    q: 'query',
    n: 'limit',
    c: 'concurrency',
    f: 'format',
    d: 'db',
  };

  const booleanFlags = new Set([
    'help',
    'version',
    'browser',
    'firecrawl',
    'fresh',
    'retry-failed',
    'no-robots',
    'robots',
    'no-cache',
    'cache',
    'no-dedupe',
    'dedupe',
    'has-instagram',
    'has-email',
    'has-phone',
    'json',
    'quiet',
    'verbose',
    'bom',
  ]);

  const positional = [];
  /** @type {Record<string, string | boolean | string[]>} */
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      if (eq !== -1) {
        const key = body.slice(0, eq);
        const val = body.slice(eq + 1);
        flags[key] = val;
        continue;
      }

      if (body.startsWith('no-') && booleanFlags.has(body)) {
        flags[body.slice(3)] = false;
        continue;
      }

      if (booleanFlags.has(body)) {
        flags[body] = true;
        continue;
      }

      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[body] = next;
        i++;
      } else {
        flags[body] = true;
      }
      continue;
    }

    if (token.startsWith('-') && token.length === 2) {
      const mapped = shortMap[token[1]];
      if (!mapped) {
        flags[token[1]] = true;
        continue;
      }
      if (booleanFlags.has(mapped)) {
        flags[mapped] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[mapped] = next;
        i++;
      } else {
        flags[mapped] = true;
      }
      continue;
    }

    positional.push(token);
  }

  const command = positional.shift() || '';
  return { command, positional, flags };
}

/**
 * Parse a positive integer flag safely.
 * @param {unknown} val
 * @param {number} fallback
 * @returns {number}
 */
export function intFlag(val, fallback) {
  if (val === undefined || val === null || val === false || val === true) return fallback;
  const n = Number.parseInt(String(val), 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Render top-level CLI help text.
 * @returns {string}
 */
export function renderHelp() {
  return `krwl v${CLI_VERSION} — zero-dependency local-business & website contact/social crawler

USAGE
  krwl <command> [options]

COMMANDS
  run        Discover -> enrich -> deduplicate -> export in one shot
  discover   Discover organizations from OpenStreetMap (free, no API key)
  import     Import seed URLs or places from .txt, .csv, .jsonl, or .json
  enrich     Crawl pending websites to extract Instagram, socials, emails & phones
  export     Export stored records to CSV, JSONL, or JSON
  inspect    Crawl a single website URL right now and print extracted data
  stats      Show SQLite database counts and coverage metrics
  suppress   Add or list suppressed emails, domains, or phone numbers

EXAMPLES
  # Test on a single website immediately (zero setup)
  krwl inspect https://tierschutz-berlin.de

  # Discover dog shelters in Berlin, crawl sites for Instagram/email/phone, export CSV
  krwl run --query animal_shelter --in "Berlin, Germany" --limit 25 --out out/shelters.csv

  # Run from a JSON profile
  krwl run --profile examples/dog-shelters.json

  # Import your own list of URLs and enrich them
  krwl import examples/urls.txt --db .krwl/custom.db
  krwl enrich --db .krwl/custom.db --concurrency 5
  krwl export --db .krwl/custom.db --out out/contacts.csv

COMMON OPTIONS
  -q, --query <preset|tag>   OSM preset (animal_shelter, vet, cafe, accountant...) or key=value
      --in <place>           City, region, or country resolved via OSM Nominatim
      --bbox <s,w,n,e>       Direct bounding box instead of --in
      --profile <file>       Load run parameters from a JSON profile
  -n, --limit <N>            Max places to discover / enrich / export (0 = unlimited)
  -c, --concurrency <N>      Parallel site enrichment workers (default: 4)
      --subpages <N>         Max subpages per site (contact/about/impressum, default: 4)
      --delay <ms>           Per-host politeness delay in ms (default: 1500)
      --browser              Enable optional Playwright fallback for JS-rendered sites
      --no-robots            Disable robots.txt checks (not recommended)
      --fresh                Bypass disk page cache
      --retry-failed         Re-attempt previously failed/blocked websites
  -d, --db <path>            SQLite database path (default: .krwl/krwl.db)
  -o, --out <path>           Output file path (CSV/JSONL/JSON)
  -f, --format <fmt>         Export format: csv | jsonl | json (default: csv)
      --has-instagram        Export only records with an Instagram handle
      --has-email            Export only records with an email address
      --has-phone            Export only records with a phone number
      --json                 Machine-readable JSON output (inspect / stats)
  -h, --help                 Show help
  -v, --version              Show version
`;
}
