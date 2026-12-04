import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { DiskCache } from '../src/core/cache.js';
import {
  CompaniesHouseKeyMissing,
  parseCompaniesHouseCsvRow,
  searchCompaniesHouse,
} from '../src/sources/companies-house.js';
import {
  importSeedsFromFile,
  parseCsv,
  parseCsvLine,
} from '../src/sources/csv-import.js';
import {
  buildOverpassQuery,
  discoverOsm,
  OSM_PRESETS,
  osmElementToPlace,
  parseOsmQuery,
  resolveArea,
} from '../src/sources/osm.js';

/**
 * Helper to create a minimal mock Fetch Response object.
 * @param {any} body
 * @param {number} [status=200]
 * @param {Record<string, string>} [headers={}]
 */
function mockResponse(body, status = 200, headers = {}) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
    },
    async json() {
      if (typeof body === 'string') return JSON.parse(body);
      return body;
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

/**
 * Helper to run a callback with a temporary directory cleaned up afterwards.
 * @template T
 * @param {(dir: string) => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krwl-test-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('osm: parseOsmQuery & OSM_PRESETS', () => {
  it('resolves animal_shelter preset and aliases cleanly without boarding noise', () => {
    const expected = [
      { key: 'amenity', value: 'animal_shelter' },
      { key: 'animal_shelter', value: null },
    ];
    assert.deepEqual(parseOsmQuery('animal_shelter'), expected);
    assert.deepEqual(parseOsmQuery('dog_shelter'), expected);
    assert.deepEqual(parseOsmQuery('dog-shelter'), expected);
    assert.deepEqual(parseOsmQuery('shelters'), expected);
    assert.deepEqual(parseOsmQuery('tierheim'), expected);
    assert.deepEqual(parseOsmQuery('animal-shelter'), expected);
    assert.ok(Array.isArray(OSM_PRESETS.animal_shelter));
  });

  it('resolves built-in global business presets and aliases', () => {
    assert.deepEqual(parseOsmQuery('vet'), [{ key: 'amenity', value: 'veterinary' }]);
    assert.deepEqual(parseOsmQuery('veterinary'), [{ key: 'amenity', value: 'veterinary' }]);
    assert.deepEqual(parseOsmQuery('pet_shop'), [{ key: 'shop', value: 'pet' }]);
    assert.deepEqual(parseOsmQuery('accountant'), [
      { key: 'office', value: 'accountant' },
      { key: 'office', value: 'tax_advisor' },
    ]);
    assert.deepEqual(parseOsmQuery('solicitor'), [
      { key: 'office', value: 'lawyer' },
      { key: 'office', value: 'notary' },
    ]);
    assert.deepEqual(parseOsmQuery('dentist'), [
      { key: 'amenity', value: 'dentist' },
      { key: 'healthcare', value: 'dentist' },
    ]);
    assert.ok(parseOsmQuery('all_businesses').length >= 6);
  });

  it('parses raw key=value, key=*, key~regex, and comma-separated combinations', () => {
    assert.deepEqual(parseOsmQuery('amenity=animal_shelter'), [
      { key: 'amenity', value: 'animal_shelter' },
    ]);
    assert.deepEqual(parseOsmQuery('animal_shelter=*'), [
      { key: 'animal_shelter', value: null },
    ]);
    assert.deepEqual(parseOsmQuery('amenity=animal_shelter, office=ngo, shop=*'), [
      { key: 'amenity', value: 'animal_shelter' },
      { key: 'office', value: 'ngo' },
      { key: 'shop', value: null },
    ]);
    assert.deepEqual(parseOsmQuery('dog_shelter, amenity=animal_shelter, shop=pet'), [
      { key: 'amenity', value: 'animal_shelter' },
      { key: 'animal_shelter', value: null },
      { key: 'shop', value: 'pet' },
    ]);
    assert.deepEqual(parseOsmQuery('name~tierheim'), [
      { key: 'name', value: 'tierheim', regex: true },
    ]);
  });

  it('throws loudly on empty or unknown presets', () => {
    assert.throws(() => parseOsmQuery(''), /non-empty/i);
    assert.throws(() => parseOsmQuery('not_a_real_preset_xyz'), /Unknown OSM preset/);
    assert.throws(() => parseOsmQuery('bad key!=val'), /Invalid OSM tag key/);
  });
});

describe('osm: resolveArea', () => {
  it('prefers administrative relation, computes areaId = 3600000000 + osmId, and converts Nominatim bbox', async () => {
    let seenUrl = '';
    let seenUserAgent = '';
    const mockFetch = async (url, init) => {
      seenUrl = String(url);
      seenUserAgent = init?.headers?.['User-Agent'] || '';
      return mockResponse([
        {
          osm_type: 'node',
          osm_id: 240109189,
          category: 'place',
          type: 'city',
          display_name: 'Berlin, Germany',
          boundingbox: ['52.3570365', '52.6770365', '13.2288599', '13.5488599'],
          address: { country_code: 'de' },
        },
        {
          osm_type: 'relation',
          osm_id: 62422,
          category: 'boundary',
          type: 'administrative',
          display_name: 'Berlin, Deutschland',
          // Nominatim order: [south, north, west, east]
          boundingbox: ['52.3382448', '52.6755087', '13.0883450', '13.7611609'],
          address: { country_code: 'de' },
        },
      ]);
    };

    const area = await resolveArea('Berlin, Germany', {
      userAgent: 'krwl-test/1.0',
      fetchImpl: mockFetch,
    });

    assert.match(seenUrl, /nominatim\.openstreetmap\.org\/search\?format=jsonv2&limit=5&addressdetails=1/);
    assert.equal(seenUserAgent, 'krwl-test/1.0');
    assert.equal(area.displayName, 'Berlin, Deutschland');
    assert.equal(area.osmType, 'relation');
    assert.equal(area.osmId, 62422);
    assert.equal(area.areaId, 3600062422);
    // Overpass order: [south, west, north, east]
    assert.deepEqual(area.bbox, [52.3382448, 13.088345, 52.6755087, 13.7611609]);
    assert.equal(area.countryCode, 'DE');
  });

  it('falls back to bbox (areaId = null) when Nominatim returns a node or way', async () => {
    const mockFetch = async () =>
      mockResponse([
        {
          osm_type: 'node',
          osm_id: 99999,
          category: 'place',
          type: 'town',
          display_name: 'Smallville, US',
          boundingbox: ['30.1', '30.4', '-97.9', '-97.6'],
          address: { country_code: 'us' },
        },
      ]);

    const area = await resolveArea('Smallville, US', { fetchImpl: mockFetch });
    assert.equal(area.osmType, 'node');
    assert.equal(area.osmId, 99999);
    assert.equal(area.areaId, null);
    assert.deepEqual(area.bbox, [30.1, -97.9, 30.4, -97.6]);
    assert.equal(area.countryCode, 'US');
  });

  it('parses direct bounding box strings without calling Nominatim', async () => {
    let called = false;
    const mockFetch = async () => {
      called = true;
      return mockResponse([]);
    };

    const area = await resolveArea('52.33, 13.08, 52.67, 13.76', { fetchImpl: mockFetch });
    assert.equal(called, false);
    assert.equal(area.areaId, null);
    assert.deepEqual(area.bbox, [52.33, 13.08, 52.67, 13.76]);
    assert.equal(area.countryCode, null);

    await assert.rejects(() => resolveArea('53.0,13.0,52.0,14.0', { fetchImpl: mockFetch }), /Invalid bounding box/);
  });

  it('caches resolved areas in DiskCache', async () => {
    await withTempDir(async (dir) => {
      const cache = new DiskCache({ dir, enabled: true });
      let hits = 0;
      const mockFetch = async () => {
        hits++;
        return mockResponse([
          {
            osm_type: 'relation',
            osm_id: 65606,
            category: 'boundary',
            type: 'administrative',
            display_name: 'London, United Kingdom',
            boundingbox: ['51.2867601', '51.6918741', '-0.5103751', '0.3340155'],
            address: { country_code: 'gb' },
          },
        ]);
      };

      const first = await resolveArea('London, UK', { fetchImpl: mockFetch, cache });
      const second = await resolveArea('london, uk', { fetchImpl: mockFetch, cache });
      assert.equal(hits, 1);
      assert.deepEqual(second, first);
      assert.equal(second.areaId, 3600065606);
    });
  });

  it('handles Nominatim HTTP errors, empty results, and network failures cleanly', async () => {
    await assert.rejects(
      () => resolveArea('Nowhere', { fetchImpl: async () => mockResponse({}, 503) }),
      /HTTP 503/
    );
    await assert.rejects(
      () => resolveArea('Nowhere', { fetchImpl: async () => mockResponse([]) }),
      /No OpenStreetMap area found/
    );
    await assert.rejects(
      () =>
        resolveArea('Nowhere', {
          fetchImpl: async () => {
            throw new Error('socket hang up');
          },
        }),
      /socket hang up/
    );
  });
});

describe('osm: buildOverpassQuery & osmElementToPlace', () => {
  it('builds Overpass QL with areaId or bbox fallback', () => {
    const filters = parseOsmQuery('animal_shelter');

    const withArea = buildOverpassQuery({ filters, areaId: 3600062422, timeoutSec: 120 });
    assert.match(withArea, /^\[out:json\]\[timeout:120\];/);
    assert.match(withArea, /area\(3600062422\)->\.searchArea;/);
    assert.match(withArea, /nwr\["amenity"="animal_shelter"\]\(area\.searchArea\);/);
    assert.match(withArea, /nwr\["animal_shelter"\]\(area\.searchArea\);/);
    assert.match(withArea, /out center tags;$/);

    const withBbox = buildOverpassQuery({
      filters,
      areaId: null,
      bbox: [52.33, 13.08, 52.67, 13.76],
      nameRegex: 'tierheim',
    });
    assert.doesNotMatch(withBbox, /->\.searchArea/);
    assert.match(
      withBbox,
      /nwr\["amenity"="animal_shelter"\]\["name"~"tierheim",i\]\(52\.33,13\.08,52\.67,13\.76\);/
    );
  });

  it('extracts contact:instagram, contact:website (preserving path), email, phone, and addr:* tags', () => {
    const wayEl = {
      type: 'way',
      id: 551234,
      center: { lat: 52.5764, lon: 13.5419 },
      tags: {
        name: 'Tierheim Berlin',
        amenity: 'animal_shelter',
        'contact:website': 'https://www.tierschutz-berlin.de/tierheim/hunde/?lang=de',
        'contact:instagram': '@tierheimberlin',
        'contact:facebook': 'tierheimberlin',
        'contact:email': 'Info@Tierschutz-Berlin.de; presse@tierschutz-berlin.de',
        'contact:phone': '+49 30 76888-0',
        'addr:housenumber': '39',
        'addr:street': 'Hausvaterweg',
        'addr:suburb': 'Falkenberg',
        'addr:city': 'Berlin',
        'addr:state': 'Berlin',
        'addr:postcode': '13057',
        'addr:country': 'de',
      },
    };

    const place = osmElementToPlace(wayEl);
    assert.equal(place.id, 'osm:way/551234');
    assert.equal(place.source, 'osm');
    assert.equal(place.source_id, 'way/551234');
    assert.equal(place.name, 'Tierheim Berlin');
    assert.equal(place.category, 'animal_shelter');
    // Full branch path and query params must be preserved.
    assert.equal(place.website, 'https://www.tierschutz-berlin.de/tierheim/hunde/?lang=de');
    assert.equal(place.host, 'tierschutz-berlin.de');
    assert.equal(place.address, '39 Hausvaterweg, Falkenberg, Berlin, 13057');
    assert.equal(place.city, 'Berlin');
    assert.equal(place.region, 'Berlin');
    assert.equal(place.postcode, '13057');
    assert.equal(place.country, 'DE');
    assert.equal(place.lat, 52.5764);
    assert.equal(place.lon, 13.5419);
    assert.deepEqual(place.osm_contacts, {
      email: 'info@tierschutz-berlin.de',
      phone: '+49 30 76888-0',
      instagram: 'https://www.instagram.com/tierheimberlin',
      facebook: 'https://www.facebook.com/tierheimberlin',
    });
    assert.equal(place.raw['contact:instagram'], '@tierheimberlin');
  });

  it('normalizes full Instagram URLs with tracking params and bare handles alike', () => {
    const el = {
      type: 'node',
      id: 123,
      lat: 51.5,
      lon: -0.12,
      tags: {
        name: 'Battersea Dogs & Cats Home',
        amenity: 'animal_shelter',
        website: 'battersea.org.uk',
        instagram: 'https://www.instagram.com/battersea/?hl=en',
        facebook: 'https://www.facebook.com/Battersea/',
        email: 'mailto:hello@battersea.org.uk',
        phone: 'tel:+44 20 7622 3626',
      },
    };

    const place = osmElementToPlace(el);
    assert.equal(place.id, 'osm:node/123');
    assert.equal(place.website, 'https://battersea.org.uk/');
    assert.equal(place.host, 'battersea.org.uk');
    assert.equal(place.osm_contacts.instagram, 'https://www.instagram.com/battersea');
    assert.equal(place.osm_contacts.facebook, 'https://www.facebook.com/Battersea');
    assert.equal(place.osm_contacts.email, 'hello@battersea.org.uk');
    assert.equal(place.osm_contacts.phone, '+44 20 7622 3626');
  });
});

describe('osm: discoverOsm mirror failover & filtering', () => {
  it('fails over across Overpass mirrors on 429 and 504, dedupes elements, and enforces limit', async () => {
    const calls = [];
    const mockFetch = async (url) => {
      const urlStr = String(url);
      calls.push(urlStr);

      if (urlStr.includes('nominatim.openstreetmap.org')) {
        return mockResponse([
          {
            osm_type: 'relation',
            osm_id: 62422,
            category: 'boundary',
            type: 'administrative',
            display_name: 'Berlin, Germany',
            boundingbox: ['52.33', '52.67', '13.08', '13.76'],
            address: { country_code: 'de' },
          },
        ]);
      }

      if (urlStr.includes('overpass-api.de')) {
        return mockResponse('Too Many Requests', 429);
      }

      if (urlStr.includes('overpass.kumi.systems')) {
        return mockResponse({
          elements: [
            {
              type: 'way',
              id: 1,
              center: { lat: 52.57, lon: 13.54 },
              tags: {
                name: 'Tierheim Berlin',
                amenity: 'animal_shelter',
                website: 'https://tierschutz-berlin.de',
              },
            },
            // Exact duplicate element ID should be deduped
            {
              type: 'way',
              id: 1,
              center: { lat: 52.57, lon: 13.54 },
              tags: { name: 'Tierheim Berlin Duplicate' },
            },
            // Unnamed element WITH website should be kept
            {
              type: 'node',
              id: 2,
              lat: 52.52,
              lon: 13.4,
              tags: {
                amenity: 'animal_shelter',
                website: 'https://shelter-two.example.org',
              },
            },
            // Unnamed element WITHOUT website should be filtered out
            {
              type: 'node',
              id: 3,
              lat: 52.51,
              lon: 13.39,
              tags: { amenity: 'animal_shelter' },
            },
            // Extra named element to test limit
            {
              type: 'node',
              id: 4,
              lat: 52.5,
              lon: 13.38,
              tags: { name: 'Shelter Three', amenity: 'animal_shelter' },
            },
          ],
        });
      }

      throw new Error(`Unexpected URL: ${urlStr}`);
    };

    const res = await discoverOsm({
      query: 'dog_shelter',
      inPlace: 'Berlin, Germany',
      limit: 2,
      fetchImpl: mockFetch,
      retryDelayMs: 1,
    });

    assert.equal(calls.length, 3);
    assert.ok(calls[1].includes('overpass-api.de'));
    assert.ok(calls[2].includes('overpass.kumi.systems'));
    assert.equal(res.rawCount, 5);
    assert.equal(res.places.length, 2);
    assert.equal(res.places[0].id, 'osm:way/1');
    assert.equal(res.places[0].country, 'DE'); // inherited from area.countryCode
    assert.equal(res.places[1].id, 'osm:node/2');
    assert.equal(res.places[1].name, null);
    assert.equal(res.places[1].website, 'https://shelter-two.example.org/');
  });

  it('retries a second round when both mirrors return 504 on round 1', async () => {
    let overpassCalls = 0;
    const mockFetch = async () => {
      overpassCalls++;
      if (overpassCalls <= 2) {
        return mockResponse('Gateway Timeout', 504);
      }
      return mockResponse({
        elements: [
          {
            type: 'node',
            id: 42,
            lat: 30.26,
            lon: -97.74,
            tags: { name: 'Austin Pets Alive!', amenity: 'animal_shelter' },
          },
        ],
      });
    };

    const res = await discoverOsm({
      query: 'animal_shelter',
      bbox: [30.1, -97.9, 30.5, -97.5],
      fetchImpl: mockFetch,
      attempts: 2,
      retryDelayMs: 5,
    });

    assert.equal(overpassCalls, 3);
    assert.equal(res.places.length, 1);
    assert.equal(res.places[0].name, 'Austin Pets Alive!');
  });

  it('fails fast on Overpass HTTP 400 without retrying', async () => {
    let attemptsSeen = 0;
    const mockFetch = async () => {
      attemptsSeen++;
      return mockResponse('Bad Query', 400);
    };

    await assert.rejects(
      () =>
        discoverOsm({
          query: 'animal_shelter',
          bbox: [51.3, -0.5, 51.7, 0.3],
          fetchImpl: mockFetch,
          attempts: 3,
          retryDelayMs: 1,
        }),
      /HTTP 400/
    );
    assert.equal(attemptsSeen, 1);
  });
});

describe('csv-import: parseCsvLine, parseCsv & importSeedsFromFile', () => {
  it('parses quoted commas, escaped quotes, CRLF, BOM, and embedded newlines', () => {
    assert.deepEqual(
      parseCsvLine('"Smith, Jones & Co",Berlin,"Quoted ""value""",'),
      ['Smith, Jones & Co', 'Berlin', 'Quoted "value"', '']
    );

    const csvText =
      '\uFEFFCompany,Homepage,Address,Notes\r\n' +
      '"Tierheim, Berlin",https://tierschutz-berlin.de,"Hausvaterweg 39\n13057 Berlin","Says ""woof"""\r\n' +
      '"Battersea",www.battersea.org.uk,"4 Battersea Park Rd",London\r\n';

    const rows = parseCsv(csvText);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].Company, 'Tierheim, Berlin');
    assert.equal(rows[0].Address, 'Hausvaterweg 39\n13057 Berlin');
    assert.equal(rows[0].Notes, 'Says "woof"');
    assert.equal(rows[1].Company, 'Battersea');
  });

  it('imports .txt seed URLs ignoring comments, blank lines, and duplicates', async () => {
    await withTempDir((dir) => {
      const fp = path.join(dir, 'urls.txt');
      fs.writeFileSync(
        fp,
        [
          '# Dog shelters',
          '',
          'https://tierschutz-berlin.de',
          'www.battersea.org.uk',
          'https://tierschutz-berlin.de/',
          '   # trailing comment',
        ].join('\n'),
        'utf8'
      );

      const places = importSeedsFromFile(fp);
      assert.equal(places.length, 2);
      assert.equal(places[0].source, 'txt');
      assert.equal(places[0].website, 'https://tierschutz-berlin.de/');
      assert.equal(places[0].host, 'tierschutz-berlin.de');
      assert.equal(places[1].website, 'https://www.battersea.org.uk/');
      assert.equal(places[1].host, 'battersea.org.uk');
    });
  });

  it('imports .csv files with BOM, quoted commas, and flexible column aliases', async () => {
    await withTempDir((dir) => {
      const fp = path.join(dir, 'shelters.csv');
      fs.writeFileSync(
        fp,
        '\uFEFFOrganization,Domain,Type,Town,Country,Zip,Address,Email,Phone,Instagram\r\n' +
          '"Paws, Claws & Rescue",pawsrescue.org,animal_shelter,Austin,US,78701,"100 Main St, Ste 2",Hello@PawsRescue.org,+1-512-555-0100,@pawsrescue\r\n',
        'utf8'
      );

      const places = importSeedsFromFile(fp);
      assert.equal(places.length, 1);
      const p = places[0];
      assert.equal(p.source, 'csv');
      assert.equal(p.name, 'Paws, Claws & Rescue');
      assert.equal(p.website, 'https://pawsrescue.org/');
      assert.equal(p.host, 'pawsrescue.org');
      assert.equal(p.category, 'animal_shelter');
      assert.equal(p.city, 'Austin');
      assert.equal(p.country, 'US');
      assert.equal(p.postcode, '78701');
      assert.equal(p.address, '100 Main St, Ste 2');
      assert.equal(p.osm_contacts.email, 'hello@pawsrescue.org');
      assert.equal(p.osm_contacts.phone, '+1-512-555-0100');
      assert.equal(p.osm_contacts.instagram, 'https://www.instagram.com/pawsrescue');
    });
  });

  it('imports .jsonl and .json files (objects, URLs, and wrapper objects)', async () => {
    await withTempDir((dir) => {
      const jsonlPath = path.join(dir, 'seeds.jsonl');
      fs.writeFileSync(
        jsonlPath,
        [
          '# jsonl seed list',
          JSON.stringify({ title: 'Dogs Trust', url: 'https://www.dogstrust.org.uk', town: 'London' }),
          JSON.stringify('https://www.bluecross.org.uk'),
          '',
        ].join('\n'),
        'utf8'
      );

      const jsonlPlaces = importSeedsFromFile(jsonlPath);
      assert.equal(jsonlPlaces.length, 2);
      assert.equal(jsonlPlaces[0].name, 'Dogs Trust');
      assert.equal(jsonlPlaces[0].city, 'London');
      assert.equal(jsonlPlaces[1].host, 'bluecross.org.uk');

      const jsonPath = path.join(dir, 'seeds.json');
      fs.writeFileSync(
        jsonPath,
        JSON.stringify({
          places: [
            { company: 'Woodgreen Pets Charity', homepage: 'woodgreen.org.uk', postcode: 'PE28 4NH' },
            'https://www.rspca.org.uk',
          ],
        }),
        'utf8'
      );

      const jsonPlaces = importSeedsFromFile(jsonPath);
      assert.equal(jsonPlaces.length, 2);
      assert.equal(jsonPlaces[0].name, 'Woodgreen Pets Charity');
      assert.equal(jsonPlaces[0].postcode, 'PE28 4NH');
      assert.equal(jsonPlaces[0].website, 'https://woodgreen.org.uk/');
      assert.equal(jsonPlaces[1].host, 'rspca.org.uk');
    });
  });
});

describe('companies-house: searchCompaniesHouse & parseCompaniesHouseCsvRow', () => {
  it('fails loudly with CompaniesHouseKeyMissing when API key is missing', async () => {
    const prev = process.env.COMPANIES_HOUSE_API_KEY;
    delete process.env.COMPANIES_HOUSE_API_KEY;
    try {
      await assert.rejects(
        () => searchCompaniesHouse({ query: 'Vet', apiKey: '' }),
        (err) => err instanceof CompaniesHouseKeyMissing && err.code === 'COMPANIES_HOUSE_KEY_MISSING'
      );
    } finally {
      if (prev !== undefined) process.env.COMPANIES_HOUSE_API_KEY = prev;
    }
  });

  it('calls Advanced Search API with Basic auth, paginates, and maps Place objects', async () => {
    const seenRequests = [];
    const mockFetch = async (url, init) => {
      const parsed = new URL(String(url));
      seenRequests.push({
        href: parsed.href,
        auth: init?.headers?.Authorization,
        startIndex: parsed.searchParams.get('start_index'),
        size: parsed.searchParams.get('size'),
        sicCodes: parsed.searchParams.get('sic_codes'),
        status: parsed.searchParams.get('company_status'),
        nameIncludes: parsed.searchParams.get('company_name_includes'),
      });

      if (parsed.searchParams.get('start_index') === '0') {
        return mockResponse({
          hits: 3,
          items: [
            {
              company_number: '01234567',
              company_name: 'GREENFIELD VETS LTD',
              company_status: 'active',
              sic_codes: ['75000'],
              registered_office_address: {
                address_line_1: '12 High Street',
                locality: 'Bristol',
                region: 'Avon',
                postal_code: 'BS1 2AA',
              },
            },
            {
              company_number: '07654321',
              company_name: 'NORTHSIDE ACCOUNTANTS LLP',
              company_status: 'active',
              sic_codes: ['69201'],
              registered_office_address: {
                premises: 'Suite 4',
                address_line_1: '20 King Street',
                locality: 'Manchester',
                postal_code: 'M2 6AG',
              },
            },
          ],
        });
      }

      return mockResponse({
        hits: 3,
        items: [
          {
            company_number: '09998888',
            company_name: 'OAKWOOD ANIMAL CARE LTD',
            company_status: 'active',
            sic_codes: ['96090'],
            registered_office_address: {
              address_line_1: '5 Park Lane',
              locality: 'Leeds',
              postal_code: 'LS1 2AB',
            },
          },
        ],
      });
    };

    const places = await searchCompaniesHouse({
      query: 'care',
      sicCodes: ['75000', '69201'],
      status: 'active',
      itemsPerPage: 2,
      maxResults: 3,
      apiKey: 'test-key-123',
      fetchImpl: mockFetch,
    });

    assert.equal(seenRequests.length, 2);
    assert.equal(
      seenRequests[0].auth,
      `Basic ${Buffer.from('test-key-123:').toString('base64')}`
    );
    assert.equal(seenRequests[0].sicCodes, '75000,69201');
    assert.equal(seenRequests[0].status, 'active');
    assert.equal(seenRequests[0].nameIncludes, 'care');
    assert.equal(seenRequests[0].size, '2');
    assert.equal(seenRequests[1].startIndex, '2');
    assert.equal(seenRequests[1].size, '1');

    assert.equal(places.length, 3);
    assert.equal(places[0].id, 'ch:01234567');
    assert.equal(places[0].source, 'companies-house');
    assert.equal(places[0].name, 'GREENFIELD VETS LTD');
    assert.equal(places[0].category, 'vet');
    assert.equal(places[0].city, 'Bristol');
    assert.equal(places[0].postcode, 'BS1 2AA');
    assert.equal(places[0].country, 'GB');
    assert.equal(places[0].address, '12 High Street, Bristol, Avon, BS1 2AA');
    assert.equal(places[1].category, 'accountant');
    assert.equal(places[2].id, 'ch:09998888');
  });

  it('returns empty array on 404 and throws on 401 unauthorized', async () => {
    const empty = await searchCompaniesHouse({
      query: 'NonExistentCoXYZ',
      apiKey: 'test-key',
      fetchImpl: async () => mockResponse({ errors: [] }, 404),
    });
    assert.deepEqual(empty, []);

    await assert.rejects(
      () =>
        searchCompaniesHouse({
          query: 'Test',
          apiKey: 'bad-key',
          fetchImpl: async () => mockResponse({ error: 'Invalid Authorization' }, 401),
        }),
      /HTTP 401/
    );
  });

  it('parses monthly Companies House bulk CSV rows without an API key', () => {
    const sampleCsv =
      'CompanyName, CompanyNumber,RegAddress.AddressLine1,RegAddress.AddressLine2,RegAddress.PostTown,RegAddress.County,RegAddress.PostCode,CompanyCategory,CompanyStatus,IncorporationDate,SICCode.SicText_1,SICCode.SicText_2,URI\n' +
      '"BRIGHT PAWS VETERINARY LTD",11223344,"44 Station Road","Unit 2","Edinburgh","Midlothian","EH1 1AA","Private Limited Company","Active","14/05/2020","75000 - Veterinary activities","None Supplied","http://business.data.gov.uk/id/company/11223344"\n' +
      '"UNMAPPED NICHE CO LTD",55667788,"10 River View","","York","","YO1 9AA","Private Limited Company","Active","01/02/2021","01490 - Raising of other animals","",""\n';

    const rows = parseCsv(sampleCsv);
    const place1 = parseCompaniesHouseCsvRow(rows[0]);
    assert.ok(place1);
    assert.equal(place1.id, 'ch:11223344');
    assert.equal(place1.source, 'companies-house');
    assert.equal(place1.source_id, '11223344');
    assert.equal(place1.name, 'BRIGHT PAWS VETERINARY LTD');
    assert.equal(place1.category, 'vet');
    assert.equal(place1.city, 'Edinburgh');
    assert.equal(place1.region, 'Midlothian');
    assert.equal(place1.postcode, 'EH1 1AA');
    assert.equal(place1.country, 'GB');
    assert.equal(place1.address, '44 Station Road, Unit 2, Edinburgh, Midlothian, EH1 1AA');
    assert.deepEqual(place1.raw.sic_codes, ['75000']);

    const place2 = parseCompaniesHouseCsvRow(rows[1]);
    assert.ok(place2);
    assert.equal(place2.category, 'Raising of other animals');

    assert.equal(parseCompaniesHouseCsvRow({ CompanyName: 'Missing Number' }), null);
    assert.equal(parseCompaniesHouseCsvRow({ CompanyNumber: '12345678' }), null);
  });
});
