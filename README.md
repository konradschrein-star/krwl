# krwl

[![CI](https://github.com/konradschrein-star/krwl/actions/workflows/ci.yml/badge.svg)](https://github.com/konradschrein-star/krwl/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40konradschreiner%2Fkrwl)](https://www.npmjs.com/package/@konradschreiner/krwl)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**Zero-dependency local-business & website contact/social crawler built on Node.js ESM, native `fetch`, and built-in `node:sqlite`.**

Discover organizations anywhere in the world via OpenStreetMap (or bring your own URL/CSV list), politely crawl their homepage + `/contact` + `/about` + `/impressum` subpages, extract **Instagram handles**, social profiles, emails, phones, and Schema.org metadata deterministically with **zero API keys**, deduplicate into SQLite, and export clean CSV/JSONL.

Distilled from an internal production crawler that resolved **286,000+ businesses into a 170 GB SQLite corpus** on a single VPS after replacing Firecrawl/Apify wrappers with a direct HTTP + local extraction pipeline.

---

## Why `krwl`

* **Zero required dependencies** — runs directly on **Node >= 22.5** (`node:sqlite`, native `fetch`, `node:test`). Optional `playwright` fallback only when you pass `--browser` for JS-only SPAs.
* **Zero API keys required** — OpenStreetMap Nominatim + Overpass discovery and website enrichment work out of the box.
* **First-class social & Instagram extraction** — pulls clean `@handle` + canonical profile URLs from `<a href>`, JSON-LD `sameAs`, and meta tags across Instagram, Facebook, TikTok, LinkedIn, X, YouTube, Threads, and WhatsApp (stripping `/p/`, `/reel/`, share buttons, and tracking params).
* **Polite by default** — respects `robots.txt` + `Crawl-delay`, enforces per-host rate limits, caches pages to disk for instant resumes, and **stops cleanly on CAPTCHAs/WAF challenges** rather than trying to defeat them.
* **Outreach-ready hygiene** — classifies role vs. personal vs. freemail addresses, filters asset/sentry/template junk, normalizes international & UK phone numbers, deduplicates organizations across domains/phones/coordinates, and supports a built-in suppression list.

---

## Quick Start (30 seconds)

Run instantly via `npx` (no install, no API keys) or install globally:

```bash
# 1. Inspect any single website right now
npx @konradschreiner/krwl inspect https://tierschutz-berlin.de

# 2. Discover dog shelters in Berlin, crawl websites for Instagram/email/phone, export CSV
npx @konradschreiner/krwl run --query animal_shelter --in "Berlin, Germany" --limit 25 --out out/shelters.csv

# 3. Or install globally so `krwl` is always on your PATH
npm install -g @konradschreiner/krwl
krwl inspect https://tierschutz-berlin.de
```

Or run straight from a clone:

```bash
git clone https://github.com/konradschrein-star/krwl.git
cd krwl
node bin/krwl.js run --profile examples/dog-shelters.json
```

Example output from `krwl inspect https://tierschutz-berlin.de`:

```text
URL:        https://tierschutz-berlin.de/
Status:     enriched
Name:       Tierheim Berlin
Instagram:  @tierschutzberlin (https://instagram.com/tierschutzberlin)
Emails:     tierheim@tierschutz-berlin.de, tierschutz@tierschutz-berlin.de, presse@tierschutz-berlin.de, ...
Phones:     +4930768880, +493076888190, ...
Socials:    facebook: https://facebook.com/TierschutzBerlin | linkedin: https://linkedin.com/company/tierschutzberlin | x: https://x.com/tvbberlin | tiktok: https://tiktok.com/@tierschutzberlin | youtube: https://youtube.com/user/tierschutzberlin
Pages:      4 crawled (quality: 85/100)
```

Optional global link:

```bash
npm link
krwl inspect https://tierschutz-berlin.de
```

---

## Architecture

```mermaid
flowchart LR
  subgraph Discovery["1. Discovery (No API Keys)"]
    OSM["OpenStreetMap<br/>Nominatim + Overpass"]
    CSV["Seed Import<br/>.txt / .csv / .jsonl"]
    CH["UK Companies House<br/>(Optional API / Bulk CSV)"]
  end

  subgraph Crawl["2. Polite Tiered Fetcher"]
    Cache["Disk Cache"]
    Robots["robots.txt +<br/>Host Rate Governor"]
    HTTP["Tier 1: Native HTTP"]
    PW["Tier 2: Optional Playwright<br/>(JS-shell fallback)"]
    SM["Sitemap & Subpage Ranker<br/>(/contact, /kontakt, /impressum, /about)"]
  end

  subgraph Extract["3. Deterministic Extraction"]
    JSONLD["Schema.org / JSON-LD"]
    Socials["Socials & Instagram<br/>@handle Normalizer"]
    Contacts["Email Classifier &<br/>Intl/UK Phone Parser"]
    Quality["Parked / Challenge<br/>Quality Scorer"]
  end

  subgraph Output["4. Storage & Export"]
    DB["Built-in SQLite<br/>(WAL, resumable)"]
    Dedupe["Entity Deduplication"]
    Export["CSV / JSONL / JSON<br/>+ Suppression Filter"]
  end

  OSM & CSV & CH --> DB
  DB --> Cache --> Robots --> HTTP --> SM
  HTTP -. JS shell .-> PW --> SM
  SM --> JSONLD & Socials & Contacts & Quality
  JSONLD & Socials & Contacts & Quality --> DB --> Dedupe --> Export
```

---

## CLI Reference

| Command | What it does |
| --- | --- |
| `krwl run` | End-to-end pipeline: discover (or `--file` / `--profile`) → enrich → deduplicate → export |
| `krwl inspect <url>` | Crawl a single site right now and print extracted Instagram, socials, emails, phones & address |
| `krwl discover` | Query OpenStreetMap by preset or raw OSM `key=value` tag in any city, region, country, or `--bbox` |
| `krwl import <file>` | Import seed URLs or places from `.txt`, `.csv`, `.jsonl`, or `.json` into SQLite |
| `krwl enrich` | Resumable worker pool crawling pending websites in SQLite |
| `krwl export` | Export deduplicated, suppression-filtered records to CSV, JSONL, or JSON |
| `krwl stats` | Show database counts and Instagram/email/phone coverage |
| `krwl suppress` | Manage opt-out suppressions (`krwl suppress add email\|domain\|phone <value>`) |
| `krwl companies-house` | Optional official UK Companies House Advanced Search importer (`COMPANIES_HOUSE_API_KEY`) |

### Built-in OSM Presets

Pass any preset to `--query` (or any raw OpenStreetMap tag like `amenity=animal_shelter`, `shop=pet`, `office=tax_advisor`, or comma-separated combinations):

* `animal_shelter` (aliases: `dog_shelter`, `tierheim`), `animal_boarding`, `vet`, `pet_shop`
* `accountant`, `lawyer`, `dentist`, `doctor`, `pharmacy`
* `restaurant`, `cafe`, `bakery`, `hotel`, `gym`, `hairdresser`
* `plumber`, `electrician`, `real_estate`, `charity`, `all_businesses`

### Export Columns (CSV)

```text
id, name, category, website, instagram_handle, instagram_url,
primary_email, all_emails, primary_phone, all_phones,
facebook, tiktok, linkedin, x_twitter, youtube,
address, city, region, postcode, country, lat, lon,
source, status, quality_score, pages_crawled, enriched_at
```

---

## Programmatic Usage

```js
import { Fetcher, enrichSite, discoverOsm } from '@konradschreiner/krwl';

const fetcher = new Fetcher({ hostDelayMs: 1500, respectRobots: true });

try {
  const { places } = await discoverOsm({
    query: 'animal_shelter',
    inPlace: 'Berlin, Germany',
    limit: 10,
  });

  for (const place of places) {
    if (!place.website) continue;
    const result = await enrichSite(place.website, { fetcher, seedPlace: place });
    console.log({
      name: result.name,
      instagram: result.enrichment.instagram_handle,
      emails: result.enrichment.emails,
      phones: result.enrichment.phones,
    });
  }
} finally {
  await fetcher.close();
}
```

---

## Optional Enhancements

`krwl` needs zero packages to run. Optional integrations unlock automatically when configured:

* **Playwright JS fallback:** install `playwright` and pass `--browser` to render client-only SPAs when plain HTTP returns an empty JS shell.
* **Custom User-Agent / proxies / Firecrawl / Companies House:** see [`.env.example`](.env.example).

---

## Testing

```bash
npm test
```

All tests run completely offline using Node's built-in `node:test` runner and a local HTTP server.

---

## Responsible Crawling & Compliance

* **Respect websites:** keep `robots.txt` enabled and use reasonable `--delay` / `--concurrency` settings. `krwl` intentionally refuses to defeat CAPTCHAs, logins, or paywalls.
* **OpenStreetMap attribution:** data discovered via Overpass/Nominatim is © OpenStreetMap contributors (ODbL).
* **Outreach compliance:** before cold-emailing or calling contacts you collect, comply with local regulations (EU GDPR / UK GDPR Article 14, PECR / TPS / CTPS, UWG § 7 in Germany, CAN-SPAM, etc.). Use `krwl suppress` to honor opt-outs permanently.

---

## License

MIT — see [`LICENSE`](LICENSE).
