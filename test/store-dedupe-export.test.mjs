import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { KrwlStore } from '../src/core/store.js';
import {
  assessRecordQuality,
  classifyNameArtefact,
  isParkedOrPlaceholder,
} from '../src/hygiene/quality.js';
import { dedupePlaces, normalizeOrgName } from '../src/hygiene/dedupe.js';
import {
  EXPORT_COLUMNS,
  csvEscape,
  exportPlaces,
  flattenPlaceForExport,
} from '../src/hygiene/export.js';

/**
 * Create a unique temporary directory for file-backed tests.
 * @returns {string}
 */
function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'krwl-test-'));
}

/**
 * Minimal RFC-4180 CSV parser for verifying exported CSV output in tests.
 * @param {string} text
 * @returns {string[][]}
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe('KrwlStore (SQLite persistence)', () => {
  it('supports CRUD, bulk transactions, merge-without-clobbering, and resume queries in :memory:', () => {
    const store = new KrwlStore(':memory:');
    try {
      const bulk = store.upsertPlaces([
        {
          id: 'osm:node/101',
          source: 'osm',
          source_id: 'node/101',
          name: 'Happy Paws Shelter',
          category: 'animal_shelter',
          website: 'https://www.happypaws.org.uk',
          address: '12 Oak Lane',
          city: null,
          postcode: 'SW1A 1AA',
          country: 'GB',
          lat: 51.501,
          lon: -0.141,
          raw: { osm_type: 'node', tags: { amenity: 'animal_shelter' } },
        },
        {
          id: 'osm:node/102',
          source: 'osm',
          source_id: 'node/102',
          name: 'Walk-in Rescue',
          category: 'animal_shelter',
          website: null,
          country: 'GB',
        },
        {
          id: 'url:tierheim-berlin.de',
          source: 'url',
          name: null,
          category: 'animal_shelter',
          website: 'tierheim-berlin.de',
          country: 'DE',
        },
        {
          id: 'osm:node/104',
          source: 'osm',
          name: 'Cloudflare Blocked Org',
          category: 'animal_shelter',
          website: 'https://blocked.example.com',
          country: 'GB',
          status: 'blocked',
          error: 'HTTP 403 challenge',
        },
        {
          id: 'osm:node/105',
          source: 'osm',
          name: 'Timeout Rescue',
          category: 'animal_shelter',
          website: 'https://timeout.example.com',
          country: 'GB',
          status: 'failed',
          error: 'ETIMEDOUT',
        },
      ]);

      assert.deepEqual(bulk, { total: 5, inserted: 5, updated: 0 });

      // Missing place returns null
      assert.equal(store.getPlace('osm:node/9999'), null);

      // Bare domain normalized and host extracted
      const berlin = store.getPlace('url:tierheim-berlin.de');
      assert.ok(berlin);
      assert.equal(berlin.website, 'https://tierheim-berlin.de/');
      assert.equal(berlin.host, 'tierheim-berlin.de');
      assert.equal(berlin.status, 'pending');

      // Place without website gets status 'no_website'
      const noWeb = store.getPlace('osm:node/102');
      assert.ok(noWeb);
      assert.equal(noWeb.status, 'no_website');

      // listPending returns only website-bearing pending rows by default
      const pending = store.listPending();
      assert.deepEqual(
        pending.map((p) => p.id),
        ['osm:node/101', 'url:tierheim-berlin.de'],
      );

      // listPending respects limit
      assert.equal(store.listPending({ limit: 1 }).length, 1);

      // listPending with retryFailed includes blocked and failed rows
      const retryable = store.listPending({ retryFailed: true });
      assert.deepEqual(
        retryable.map((p) => p.id),
        ['osm:node/101', 'url:tierheim-berlin.de', 'osm:node/104', 'osm:node/105'],
      );

      // saveEnrichment preserves existing OSM name & coordinates while filling missing fields
      const enriched101 = store.saveEnrichment('osm:node/101', {
        status: 'enriched',
        name: 'Some Website Title That Should Not Clobber OSM',
        city: 'London',
        region: 'Greater London',
        enrichment: {
          instagram_handle: 'happypawsuk',
          instagram_url: 'https://www.instagram.com/happypawsuk/',
          socials: {
            instagram: 'https://www.instagram.com/happypawsuk/',
            facebook: 'https://www.facebook.com/happypawsuk',
          },
          emails: ['hello@happypaws.org.uk'],
          phones: ['+44 20 7946 0123'],
          description: 'Independent dog and cat rehoming centre.',
          pages_crawled: 4,
          provenance: { fetched_at: '2026-12-04T00:00:00Z' },
          quality_flags: [],
        },
      });

      assert.equal(enriched101.name, 'Happy Paws Shelter');
      assert.equal(enriched101.lat, 51.501);
      assert.equal(enriched101.lon, -0.141);
      assert.equal(enriched101.city, 'London');
      assert.equal(enriched101.region, 'Greater London');
      assert.equal(enriched101.status, 'enriched');
      assert.ok(enriched101.enriched_at);
      assert.equal(enriched101.enrichment.instagram_handle, 'happypawsuk');

      // saveEnrichment fills missing name when originally null
      const enrichedBerlin = store.saveEnrichment('url:tierheim-berlin.de', {
        status: 'enriched',
        name: 'Tierheim Berlin e.V.',
        city: 'Berlin',
        enrichment: {
          emails: ['info@tierheim-berlin.de'],
          phones: [],
          socials: { youtube: 'https://youtube.com/@tierheimberlin' },
          pages_crawled: 2,
          quality_flags: [],
        },
      });
      assert.equal(enrichedBerlin.name, 'Tierheim Berlin e.V.');
      assert.equal(enrichedBerlin.city, 'Berlin');

      // Re-upserting an enriched place does NOT wipe enrichment or revert status
      const reupsert = store.upsertPlace({
        id: 'osm:node/101',
        source: 'osm',
        name: 'Happy Paws Shelter',
        website: 'https://www.happypaws.org.uk',
      });
      assert.deepEqual(reupsert, { id: 'osm:node/101', inserted: false });
      const afterReupsert = store.getPlace('osm:node/101');
      assert.equal(afterReupsert.status, 'enriched');
      assert.equal(afterReupsert.enrichment.instagram_handle, 'happypawsuk');

      // Adding a website to a 'no_website' place upgrades it to 'pending'
      store.upsertPlace({
        id: 'osm:node/102',
        source: 'osm',
        website: 'https://walkinrescue.org',
      });
      const upgraded = store.getPlace('osm:node/102');
      assert.equal(upgraded.status, 'pending');
      assert.equal(upgraded.host, 'walkinrescue.org');

      // listPlaces filters cleanly across columns and enrichment channels
      assert.deepEqual(
        store.listPlaces({ hasInstagram: true }).map((p) => p.id),
        ['osm:node/101'],
      );
      assert.deepEqual(
        store.listPlaces({ hasEmail: true, country: 'de' }).map((p) => p.id),
        ['url:tierheim-berlin.de'],
      );
      assert.deepEqual(
        store.listPlaces({ hasPhone: true }).map((p) => p.id),
        ['osm:node/101'],
      );
      assert.deepEqual(
        store.listPlaces({ status: 'enriched', limit: 1 }).map((p) => p.id),
        ['osm:node/101'],
      );

      // Suppressions
      store.addSuppression('email', 'OptOut@HappyPaws.org.uk', 'requested removal');
      store.addSuppression('domain', 'https://www.Blocked-Domain.com/page', 'opt-out');
      store.addSuppression('phone', '+44 20 7946 0123', 'do not call');

      assert.equal(store.isSuppressed('email', 'optout@happypaws.org.uk'), true);
      assert.equal(store.isSuppressed('email', 'hello@happypaws.org.uk'), false);
      assert.equal(store.isSuppressed('domain', 'sub.blocked-domain.com'), true);
      assert.equal(store.isSuppressed('domain', 'happypaws.org.uk'), false);
      assert.equal(store.isSuppressed('phone', '+44 (20) 7946-0123'), true);
      assert.equal(store.isSuppressed('phone', '442079460123'), true);
      assert.equal(store.listSuppressions().length, 3);

      assert.throws(() => store.addSuppression('fax', '12345'), /Invalid suppression kind/);
      assert.throws(() => store.saveEnrichment('does:not:exist', {}), /Place not found/);

      // Stats reflect exact totals
      const st = store.stats();
      assert.equal(st.total, 5);
      assert.equal(st.byStatus.enriched, 2);
      assert.equal(st.byStatus.pending, 1);
      assert.equal(st.byStatus.blocked, 1);
      assert.equal(st.byStatus.failed, 1);
      assert.equal(st.byStatus.no_website, 0);
      assert.equal(st.withWebsite, 5);
      assert.equal(st.withInstagram, 1);
      assert.equal(st.withEmail, 2);
      assert.equal(st.withPhone, 1);
      assert.equal(st.withAnySocial, 2);
      assert.equal(st.suppressions, 3);
    } finally {
      store.close();
      store.close(); // idempotent close
    }
  });

  it('creates nested parent directories and persists across reopens on disk', () => {
    const tmpDir = makeTempDir();
    const dbPath = path.join(tmpDir, 'nested', 'state', 'krwl.db');
    try {
      const store1 = new KrwlStore(dbPath);
      store1.upsertPlace({
        id: 'osm:way/42',
        source: 'osm',
        name: 'Disk Persisted Rescue',
        website: 'https://diskrescue.org',
      });
      store1.addSuppression('domain', 'spam.example.org', 'spam');
      store1.close();

      assert.equal(fs.existsSync(dbPath), true);

      const store2 = new KrwlStore(dbPath);
      try {
        const place = store2.getPlace('osm:way/42');
        assert.ok(place);
        assert.equal(place.name, 'Disk Persisted Rescue');
        assert.equal(place.host, 'diskrescue.org');
        assert.equal(store2.isSuppressed('domain', 'spam.example.org'), true);
      } finally {
        store2.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('quality.js (hygiene & artefact detection)', () => {
  it('classifies anti-bot, HTTP error, parked, and generic titles without false positives', () => {
    const artefacts = [
      'Just a moment...',
      'Attention Required! | Cloudflare',
      'example.org used Cloudflare to restrict access',
      'Security Verification',
      'Vercel Security Checkpoint',
      'Access Denied',
      '403 Forbidden',
      '404 Not Found',
      'Domain for Sale',
      'Coming Soon',
      'Under Construction',
      'Index of /',
      'Home',
      'Untitled',
      'ParkingCrew',
      'GoDaddy',
      'Sedoparking',
      'https://example.org',
      '12345',
    ];
    for (const title of artefacts) {
      const res = classifyNameArtefact(title);
      assert.equal(res.isArtefact, true, `Expected "${title}" to be classified as an artefact`);
      assert.ok(res.reason, `Expected non-empty reason for "${title}"`);
    }

    const legitimateNames = [
      'Happy Paws Rescue Ltd',
      'Tierheim Berlin e.V.',
      'Challenge Consulting',
      'Momentum Fitness Studio',
      'Home Instead Senior Care',
      '500 Degrees Pizza',
      '404 Coffee Roasters',
      'Welcome Home Dog Sanctuary',
    ];
    for (const name of legitimateNames) {
      const res = classifyNameArtefact(name);
      assert.equal(res.isArtefact, false, `Unexpected false positive on "${name}" (${res.reason})`);
      assert.equal(res.reason, null);
    }
  });

  it('detects parked and placeholder HTML pages without falsely flagging real pages', () => {
    assert.equal(
      isParkedOrPlaceholder('<html><body><script src="https://parkingcrew.net/assets.js"></script></body></html>', '')
        .parked,
      true,
    );
    assert.equal(
      isParkedOrPlaceholder('<html><body><h1>This domain is for sale</h1></body></html>', 'example.com').parked,
      true,
    );
    assert.equal(
      isParkedOrPlaceholder('<html><body><p>Website coming soon!</p></body></html>', 'Coming Soon').parked,
      true,
    );
    assert.equal(
      isParkedOrPlaceholder('<html><head><title>Index of /</title></head><body></body></html>', '').parked,
      true,
    );

    // Real page mentioning "coming soon" inside a longer body must NOT be flagged as parked
    const longRealPage = `
      <html>
        <head><title>Happy Paws Animal Sanctuary</title></head>
        <body>
          <h1>Happy Paws Animal Sanctuary</h1>
          <p>${'We rehome dogs and cats across the region every week. '.repeat(25)}</p>
          <p>Our summer adoption fair is coming soon — join us on Saturday!</p>
        </body>
      </html>
    `;
    const realRes = isParkedOrPlaceholder(longRealPage, 'Happy Paws Animal Sanctuary');
    assert.equal(realRes.parked, false);
    assert.equal(realRes.reason, null);
  });

  it('scores record quality accurately and marks blocked/artefact records unpublishable', () => {
    const rich = assessRecordQuality({
      name: 'Happy Paws Sanctuary',
      category: 'animal_shelter',
      website: 'https://happypaws.org',
      address: '12 Oak Lane',
      city: 'London',
      lat: 51.5,
      lon: -0.14,
      status: 'enriched',
      enrichment: {
        instagram_handle: 'happypaws',
        emails: ['info@happypaws.org'],
        phones: ['+44 20 7946 0123'],
        description: 'Dog rescue',
        quality_flags: [],
      },
    });
    assert.equal(rich.score, 100);
    assert.equal(rich.publishable, true);
    assert.deepEqual(rich.flags, []);

    const cloudflareBlocked = assessRecordQuality({
      name: 'Just a moment...',
      website: 'https://blocked.org',
      status: 'blocked',
      enrichment: { emails: [], phones: [], socials: {} },
    });
    assert.equal(cloudflareBlocked.score, 0);
    assert.equal(cloudflareBlocked.publishable, false);
    assert.ok(cloudflareBlocked.flags.includes('name_artefact'));
    assert.ok(cloudflareBlocked.flags.includes('fetch_blocked'));

    const missingName = assessRecordQuality({
      name: '',
      website: 'https://noname.org',
      status: 'enriched',
      enrichment: { emails: ['hi@noname.org'] },
    });
    assert.equal(missingName.publishable, false);
    assert.ok(missingName.flags.includes('missing_name'));
  });
});

describe('dedupe.js (organization normalization & deterministic clustering)', () => {
  it('normalizes organization names by stripping diacritics, punctuation, and legal suffixes', () => {
    assert.equal(normalizeOrgName('Tierheim Berlin e.V.'), 'tierheim berlin');
    assert.equal(normalizeOrgName('Tierheim Berlin e. V.'), 'tierheim berlin');
    assert.equal(normalizeOrgName('Tierheim Berlin EV'), 'tierheim berlin');
    assert.equal(normalizeOrgName('Happy Paws Rescue Ltd.'), 'happy paws rescue');
    assert.equal(normalizeOrgName('Happy Paws Rescue Limited'), 'happy paws rescue');
    assert.equal(normalizeOrgName('Münchener Tierschutz GmbH'), 'munchener tierschutz');
    assert.equal(normalizeOrgName('Hundehilfe Straße GmbH & Co. KG'), 'hundehilfe strasse');
    assert.equal(normalizeOrgName('Hope Rescue, Inc.'), 'hope rescue');
    assert.equal(normalizeOrgName('Hope Rescue LLC'), 'hope rescue');
    assert.equal(normalizeOrgName('Smith & Sons LLP'), 'smith and sons');
    assert.equal(normalizeOrgName('Paws Community (CIC)'), 'paws community');
    assert.equal(normalizeOrgName('Paws Community Charity'), 'paws community');
    assert.equal(normalizeOrgName('Nordic Vet AG'), 'nordic vet');
    assert.equal(normalizeOrgName('Nordic Vet PLC'), 'nordic vet');
    assert.equal(normalizeOrgName('Mini Rescue UG'), 'mini rescue');
  });

  it('merges duplicates by same domain, same phone, and same name + postcode/geo while isolating shared platforms', () => {
    const input = [
      // Cluster 1: Same registrable host (happypaws.org.uk)
      {
        id: 'osm:node/1',
        source: 'osm',
        source_id: 'node/1',
        name: 'Happy Paws Rescue',
        website: 'https://www.happypaws.org.uk',
        host: 'happypaws.org.uk',
        address: '10 High St',
        city: 'Bristol',
        lat: 51.4545,
        lon: -2.5879,
        status: 'enriched',
        enrichment: {
          instagram_handle: 'happypawsbristol',
          instagram_url: 'https://www.instagram.com/happypawsbristol/',
          emails: ['hello@happypaws.org.uk'],
          phones: ['+44 117 496 0001'],
          socials: { facebook: 'https://facebook.com/happypawsbristol' },
          pages_crawled: 3,
        },
      },
      {
        id: 'ch:09998888',
        source: 'companies-house',
        source_id: '09998888',
        name: 'Happy Paws Rescue Ltd',
        website: 'https://shop.happypaws.org.uk/donate',
        postcode: 'BS1 1AA',
        country: 'GB',
        status: 'enriched',
        enrichment: {
          instagram_handle: 'happypawsshop',
          emails: ['donations@happypaws.org.uk', 'hello@happypaws.org.uk'],
          phones: ['+44 117 496 0002'],
          socials: { tiktok: 'https://tiktok.com/@happypaws' },
          pages_crawled: 2,
        },
      },

      // Cluster 2: Same normalized primary phone (different formatting, different/missing website)
      {
        id: 'osm:node/2',
        source: 'osm',
        source_id: 'node/2',
        name: 'Sunny Tails Sanctuary',
        website: 'https://sunnytails.org',
        status: 'enriched',
        enrichment: {
          emails: ['contact@sunnytails.org'],
          phones: ['+44 20 7946 0555'],
        },
      },
      {
        id: 'csv:row/2',
        source: 'csv',
        source_id: 'row/2',
        name: 'Sunny Tails Dog Home',
        website: null,
        city: 'Manchester',
        status: 'pending',
        enrichment: {
          phones: ['0044 (20) 7946-0555'],
          emails: ['adopt@sunnytails.org'],
        },
      },

      // Cluster 3: Same normalized org name + within 0.25 km
      {
        id: 'osm:node/3',
        source: 'osm',
        source_id: 'node/3',
        name: 'Tierheim Nord e.V.',
        lat: 53.5511,
        lon: 9.9937,
        status: 'enriched',
        enrichment: { emails: ['info@tierheim-nord.de'] },
      },
      {
        id: 'csv:row/3',
        source: 'csv',
        source_id: 'row/3',
        name: 'Tierheim Nord',
        lat: 53.5515, // ~0.05 km away
        lon: 9.9941,
        postcode: '20095',
        status: 'pending',
        enrichment: { phones: ['+49 40 1234567'] },
      },

      // Cluster 4: Same normalized org name + same postcode (no coords)
      {
        id: 'osm:node/4',
        source: 'osm',
        source_id: 'node/4',
        name: 'Canine Care Charity',
        postcode: 'EC1A 1BB',
        status: 'pending',
      },
      {
        id: 'ch:11223344',
        source: 'companies-house',
        source_id: '11223344',
        name: 'Canine Care Ltd',
        postcode: 'ec1a1bb',
        city: 'London',
        status: 'pending',
      },

      // Non-duplicates sharing facebook.com or wixsite.com subdomains MUST NOT merge!
      {
        id: 'osm:node/5',
        source: 'osm',
        source_id: 'node/5',
        name: 'Eastside Dog Rescue',
        website: 'https://www.facebook.com/eastsidedogrescue',
        host: 'facebook.com',
        status: 'enriched',
        enrichment: { emails: ['east@example.org'] },
      },
      {
        id: 'osm:node/6',
        source: 'osm',
        source_id: 'node/6',
        name: 'Westside Cat Sanctuary',
        website: 'https://facebook.com/westsidecats',
        host: 'facebook.com',
        status: 'enriched',
        enrichment: { emails: ['west@example.org'] },
      },
      {
        id: 'osm:node/8',
        source: 'osm',
        source_id: 'node/8',
        name: 'River Valley Shelter',
        website: 'https://rivervalley.wixsite.com/home',
        status: 'pending',
      },
      {
        id: 'osm:node/9',
        source: 'osm',
        source_id: 'node/9',
        name: 'Hilltop Animal Trust',
        website: 'https://hilltoptrust.wixsite.com/main',
        status: 'pending',
      },

      // Non-duplicate with same name far away (> 0.25 km) and different postcode
      {
        id: 'osm:node/7',
        source: 'osm',
        source_id: 'node/7',
        name: 'Tierheim Nord e.V.',
        lat: 52.52, // Berlin, > 250 km from Hamburg
        lon: 13.405,
        postcode: '10115',
        status: 'pending',
      },
    ];

    const res = dedupePlaces(input, { distanceKm: 0.25 });

    assert.equal(res.mergedCount, 4);
    assert.equal(res.unique.length, 9);
    assert.equal(res.groups.length, 4);

    // Verify Cluster 1 merged richly without mutating input
    const c1 = res.unique.find((p) => p.id === 'osm:node/1');
    assert.ok(c1);
    assert.equal(c1.postcode, 'BS1 1AA');
    assert.equal(c1.city, 'Bristol');
    assert.deepEqual(c1.enrichment.emails, [
      'hello@happypaws.org.uk',
      'donations@happypaws.org.uk',
    ]);
    assert.deepEqual(c1.enrichment.phones, ['+44 117 496 0001', '+44 117 496 0002']);
    assert.deepEqual(c1.enrichment.instagram_handles, ['happypawsbristol', 'happypawsshop']);
    assert.equal(c1.enrichment.socials.facebook, 'https://facebook.com/happypawsbristol');
    assert.equal(c1.enrichment.socials.tiktok, 'https://tiktok.com/@happypaws');
    assert.ok(c1.source_ids.includes('node/1'));
    assert.ok(c1.source_ids.includes('09998888'));
    // Original input not mutated
    assert.equal(input[0].postcode, undefined);

    // Verify Cluster 2 merged by phone
    const c2 = res.unique.find((p) => p.id === 'osm:node/2');
    assert.ok(c2);
    assert.equal(c2.city, 'Manchester');
    assert.deepEqual(c2.enrichment.emails, ['contact@sunnytails.org', 'adopt@sunnytails.org']);

    // Verify Cluster 3 merged by name + geo
    const c3 = res.unique.find((p) => p.id === 'osm:node/3');
    assert.ok(c3);
    assert.equal(c3.postcode, '20095');
    assert.deepEqual(c3.enrichment.phones, ['+49 40 1234567']);

    // Verify Cluster 4 merged by name + postcode
    const c4 = res.unique.find((p) => p.id === 'osm:node/4' || p.id === 'ch:11223344');
    assert.ok(c4);
    assert.equal(c4.city, 'London');

    // Verify facebook.com & wixsite.com organizations were NOT merged
    assert.ok(res.unique.find((p) => p.id === 'osm:node/5'));
    assert.ok(res.unique.find((p) => p.id === 'osm:node/6'));
    assert.ok(res.unique.find((p) => p.id === 'osm:node/8'));
    assert.ok(res.unique.find((p) => p.id === 'osm:node/9'));

    // Verify distant Tierheim Nord was NOT merged
    assert.ok(res.unique.find((p) => p.id === 'osm:node/7'));

    // Verify group reasons
    const reasons = new Set(res.groups.map((g) => g.reason));
    assert.ok(reasons.has('same_host'));
    assert.ok(reasons.has('same_phone'));
    assert.ok(reasons.has('name_geo'));
    assert.ok(reasons.has('name_postcode'));
  });
});

describe('export.js (CSV, JSONL, JSON & suppression filtering)', () => {
  it('escapes RFC-4180 CSV values including commas, quotes, newlines, and optional formula neutralization', () => {
    assert.equal(csvEscape('plain text'), 'plain text');
    assert.equal(csvEscape('Hello, World'), '"Hello, World"');
    assert.equal(csvEscape('He said "hi"'), '"He said ""hi"""');
    assert.equal(csvEscape('Line 1\nLine 2'), '"Line 1\nLine 2"');
    assert.equal(csvEscape('Line 1\r\nLine 2'), '"Line 1\r\nLine 2"');
    assert.equal(csvEscape(null), '');
    assert.equal(csvEscape(undefined), '');
    assert.equal(csvEscape('@pawsrescue'), '@pawsrescue');
    assert.equal(csvEscape('=SUM(A1:A2)', { neutralizeFormulas: true }), "'=SUM(A1:A2)");
    assert.equal(csvEscape('=HYPERLINK("http://x","click")', { neutralizeFormulas: true }), '"\'=HYPERLINK(""http://x"",""click"")"');
  });

  it('flattens places with @handle Instagram formatting and filters suppressed emails, phones, and domains', () => {
    const place = {
      id: 'osm:node/500',
      source: 'osm',
      name: 'Paws, Claws & "Friends" Rescue',
      category: 'animal_shelter',
      website: 'https://pawsfriends.org',
      host: 'pawsfriends.org',
      address: '10 Main St\nSuite 2',
      city: 'Leeds',
      region: 'West Yorkshire',
      postcode: 'LS1 1AA',
      country: 'GB',
      lat: 53.7997,
      lon: -1.5492,
      status: 'enriched',
      enriched_at: '2026-12-04T06:00:00Z',
      enrichment: {
        instagram_handle: 'pawsfriends_uk',
        instagram_url: 'https://www.instagram.com/pawsfriends_uk/',
        emails: ['blocked@pawsfriends.org', 'agency@suppressed-agency.com', 'adopt@pawsfriends.org'],
        phones: ['+44 113 496 0000', '+44 113 496 9999'],
        socials: {
          facebook: 'https://facebook.com/pawsfriends',
          tiktok: 'https://tiktok.com/@pawsfriends',
          linkedin: 'https://linkedin.com/company/pawsfriends',
          twitter: 'https://x.com/pawsfriends',
          youtube: 'https://youtube.com/@pawsfriends',
        },
        pages_crawled: 5,
      },
    };

    const flat = flattenPlaceForExport(place, {
      suppressedEmails: ['BLOCKED@pawsfriends.org'],
      suppressedDomains: ['suppressed-agency.com'],
      suppressedPhones: ['+44 (113) 496-0000'],
    });

    assert.deepEqual(Object.keys(flat), [...EXPORT_COLUMNS]);
    assert.equal(flat.instagram_handle, '@pawsfriends_uk');
    assert.equal(flat.instagram_url, 'https://www.instagram.com/pawsfriends_uk/');
    assert.equal(flat.primary_email, 'adopt@pawsfriends.org');
    assert.equal(flat.all_emails, 'adopt@pawsfriends.org');
    assert.equal(flat.primary_phone, '+44 113 496 9999');
    assert.equal(flat.all_phones, '+44 113 496 9999');
    assert.equal(flat.facebook, 'https://facebook.com/pawsfriends');
    assert.equal(flat.x_twitter, 'https://x.com/pawsfriends');
    assert.equal(flat.pages_crawled, 5);
    assert.equal(flat.quality_score, 100);

    // Place without Instagram produces empty strings for handle and URL
    const noIg = flattenPlaceForExport({
      id: 'osm:node/501',
      name: 'Quiet Shelter',
      website: 'https://quiet.org',
      status: 'pending',
    });
    assert.equal(noIg.instagram_handle, '');
    assert.equal(noIg.instagram_url, '');

    // Place whose own domain is suppressed has outreach fields cleared
    const suppressedSite = flattenPlaceForExport(place, {
      suppressedDomains: ['pawsfriends.org'],
    });
    assert.equal(suppressedSite.website, '');
    assert.equal(suppressedSite.primary_email, '');
    assert.equal(suppressedSite.primary_phone, '');
    assert.equal(suppressedSite.instagram_handle, '');
    assert.equal(suppressedSite.instagram_url, '');
  });

  it('exports CSV, JSONL, and JSON to strings and files with automatic directory creation', () => {
    const store = new KrwlStore(':memory:');
    const tmpDir = makeTempDir();
    try {
      store.upsertPlace({
        id: 'osm:node/701',
        source: 'osm',
        name: 'Bark, Woof & "Wag"\nShelter',
        category: 'animal_shelter',
        website: 'https://barkwag.org',
        city: 'Oxford',
        country: 'GB',
        lat: 51.752,
        lon: -1.2577,
      });
      store.saveEnrichment('osm:node/701', {
        status: 'enriched',
        enrichment: {
          instagram_url: 'https://www.instagram.com/barkwag_ox/',
          emails: ['nope@barkwag.org', 'team@barkwag.org'],
          phones: ['+44 1865 000111'],
          socials: { facebook: 'https://facebook.com/barkwag' },
          pages_crawled: 3,
        },
      });
      store.addSuppression('email', 'nope@barkwag.org', 'unsubscribed');

      const places = store.listPlaces();

      // CSV to disk (passing KrwlStore directly as suppressions)
      const csvPath = path.join(tmpDir, 'out', 'leads.csv');
      const csvRes = exportPlaces(places, {
        format: 'csv',
        outPath: csvPath,
        suppressions: store,
      });
      assert.deepEqual(csvRes, { count: 1, outPath: csvPath });

      const csvRaw = fs.readFileSync(csvPath, 'utf8');
      const parsed = parseCsv(csvRaw.trimEnd());
      assert.equal(parsed.length, 2);
      assert.deepEqual(parsed[0], [...EXPORT_COLUMNS]);

      const idx = (col) => EXPORT_COLUMNS.indexOf(col);
      assert.equal(parsed[1][idx('name')], 'Bark, Woof & "Wag"\nShelter');
      assert.equal(parsed[1][idx('instagram_handle')], '@barkwag_ox');
      assert.equal(parsed[1][idx('instagram_url')], 'https://www.instagram.com/barkwag_ox/');
      assert.equal(parsed[1][idx('primary_email')], 'team@barkwag.org');
      assert.equal(parsed[1][idx('all_emails')], 'team@barkwag.org');

      // JSONL in-memory
      const jsonlRes = exportPlaces(places, {
        format: 'jsonl',
        suppressions: store.listSuppressions(),
      });
      assert.equal(jsonlRes.count, 1);
      assert.equal(jsonlRes.outPath, null);
      const jsonlLines = jsonlRes.content.trim().split('\n');
      assert.equal(jsonlLines.length, 1);
      const obj = JSON.parse(jsonlLines[0]);
      assert.equal(obj.instagram_handle, '@barkwag_ox');
      assert.equal(obj.primary_email, 'team@barkwag.org');

      // JSON to disk
      const jsonPath = path.join(tmpDir, 'out', 'leads.json');
      const jsonRes = exportPlaces(places, {
        format: 'json',
        outPath: jsonPath,
        suppressions: store,
      });
      assert.deepEqual(jsonRes, { count: 1, outPath: jsonPath });
      const parsedJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      assert.equal(parsedJson.length, 1);
      assert.equal(parsedJson[0].id, 'osm:node/701');
      assert.equal(parsedJson[0].instagram_handle, '@barkwag_ox');

      // Invalid format fails loudly
      assert.throws(() => exportPlaces(places, { format: 'xml' }), /Unsupported export format/);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
