import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeUrl,
  hostOf,
  registrableHost,
  slugify,
  uniqStrings,
  safeJsonParse,
  haversineKm,
  mapPool,
} from '../src/core/util.js';
import {
  decodeEntities,
  htmlToText,
  extractMeta,
  extractLinks,
} from '../src/core/html.js';

describe('util.js core helpers', () => {
  it('normalizes URLs and resolves relative paths while rejecting non-http schemes', () => {
    assert.equal(normalizeUrl('example.de/kontakt#top'), 'https://example.de/kontakt');
    assert.equal(normalizeUrl('/impressum', 'https://tierheim-berlin.de/team'), 'https://tierheim-berlin.de/impressum');
    assert.equal(normalizeUrl('//cdn.example.org/page'), 'https://cdn.example.org/page');
    assert.equal(normalizeUrl('mailto:info@example.de'), null);
    assert.equal(normalizeUrl('javascript:void(0)'), null);
  });

  it('extracts hostOf and registrableHost including multi-part TLDs', () => {
    assert.equal(hostOf('https://www.tierheim-berlin.de/kontakt'), 'tierheim-berlin.de');
    assert.equal(registrableHost('https://sub.dogs.co.uk/rehoming'), 'dogs.co.uk');
    assert.equal(registrableHost('https://mail.tierheim-muenchen.de'), 'tierheim-muenchen.de');
  });

  it('slugifies German umlauts and sharp s cleanly', () => {
    assert.equal(slugify('Tierheim München & Straße'), 'tierheim-munchen-and-strasse');
    assert.equal(slugify('Berlin Berlin Shelter'), 'berlin-shelter');
  });

  it('deduplicates strings case-insensitively and parses JSON safely', () => {
    assert.deepEqual(uniqStrings(['Berlin', 'berlin', '  München ', '', null]), ['Berlin', 'München']);
    assert.deepEqual(safeJsonParse('{"a":1}'), { a: 1 });
    assert.equal(safeJsonParse('{bad', null), null);
  });

  it('computes Haversine distance and preserves order in mapPool', async () => {
    // Berlin to Munich is ~504 km
    const km = haversineKm(52.52, 13.405, 48.1351, 11.582);
    assert.ok(km > 495 && km < 515, `expected ~504km, got ${km}`);

    const out = await mapPool([1, 2, 3, 4], 2, async (n) => n * 10);
    assert.deepEqual(out, [10, 20, 30, 40]);
  });
});

describe('html.js decodeEntities', () => {
  it('decodes German/European umlauts with exact case preservation', () => {
    assert.equal(
      decodeEntities('&Auml;rzte &amp; Tier&auml;rzte in M&uuml;nchen &ndash; Gro&szlig; &Ouml;ffnungszeiten &ouml;ffentlich &Uuml;ber'),
      'Ärzte & Tierärzte in München – Groß Öffnungszeiten öffentlich Über'
    );
  });

  it('decodes spaces, dashes, quotes, and numeric decimal/hex references safely without double-decoding', () => {
    assert.equal(decodeEntities('Tel:&nbsp;+49&mdash;30&#45;123&#x20;456'), 'Tel: +49—30-123 456');
    assert.equal(decodeEntities('&#38;lt;script&#38;gt;'), '&lt;script&gt;');
    assert.equal(decodeEntities('&#x1F436; &#128; &#xD800; &#99999999;'), '🐶 € &#xD800; &#99999999;');
    assert.equal(decodeEntities('&unknownentity; stays'), '&unknownentity; stays');
  });
});

describe('html.js htmlToText', () => {
  it('drops script, style, noscript, svg, and template while preserving block line breaks', () => {
    const html = `
      <!doctype html>
      <html lang="de">
      <head>
        <title>Tierheim Berlin</title>
        <style>.hero { color: red; }</style>
        <script>const secret = "leak@example.com";</script>
      </head>
      <body>
        <!-- hidden comment -->
        <header><h1>Tierheim&nbsp;Berlin</h1></header>
        <svg><title>Icon</title><path d="M0 0h10v10z"/></svg>
        <noscript>Please enable JS</noscript>
        <template><div>Template placeholder</div></template>
        <main>
          <p>Hausvaterweg\u200b 39<br>13057 Berlin</p>
          <p>E-Mail: info<!-- nospam -->@tierheim-berlin.de</p>
        </main>
      </body>
      </html>
    `;

    const text = htmlToText(html);
    assert.ok(text.includes('Tierheim Berlin'));
    assert.ok(text.includes('Hausvaterweg 39\n13057 Berlin'));
    assert.ok(text.includes('info@tierheim-berlin.de'));
    assert.ok(!text.includes('leak@example.com'));
    assert.ok(!text.includes('color: red'));
    assert.ok(!text.includes('enable JS'));
    assert.ok(!text.includes('Template placeholder'));
    assert.ok(!text.includes('M0 0h10'));
    assert.ok(!text.includes('\u200b'));
  });

  it('supports optional maxChars truncation at word boundaries', () => {
    const html = '<p>Alpha beta gamma delta epsilon zeta</p>';
    const truncated = htmlToText(html, { maxChars: 18 });
    assert.ok(truncated.length <= 18);
    assert.equal(truncated, 'Alpha beta gamma');
  });
});

describe('html.js extractMeta', () => {
  it('extracts title, description, canonical, lang, and OpenGraph tags regardless of attribute order', () => {
    const html = `
      <html lang="de-DE">
      <head>
        <!-- <title>Commented Title</title> -->
        <title>Tierheim M&uuml;nchen &ndash; Tierschutzverein</title>
        <meta content="Hunde, Katzen &amp; Kleintiere suchen ein Zuhause." name="description">
        <link href="https://www.tierschutzverein-muenchen.de/" rel="canonical">
        <meta property="og:site_name" content="Tierheim M&uuml;nchen">
        <meta content="Willkommen im Tierheim" property="og:title">
        <meta property="og:description" content="Gemeinsam f&uuml;r Tiere.">
      </head>
      </html>
    `;

    const meta = extractMeta(html);
    assert.deepEqual(meta, {
      title: 'Tierheim München – Tierschutzverein',
      description: 'Hunde, Katzen & Kleintiere suchen ein Zuhause.',
      canonical: 'https://www.tierschutzverein-muenchen.de/',
      lang: 'de-DE',
      ogSiteName: 'Tierheim München',
      ogTitle: 'Willkommen im Tierheim',
      ogDescription: 'Gemeinsam für Tiere.',
    });
  });

  it('returns null fields for empty or minimal HTML', () => {
    assert.deepEqual(extractMeta(''), {
      title: null,
      description: null,
      canonical: null,
      lang: null,
      ogSiteName: null,
      ogTitle: null,
      ogDescription: null,
    });
  });
});

describe('html.js extractLinks', () => {
  it('resolves relative URLs, preserves mailto/tel, falls back to aria-label, and skips scripts/hashes', () => {
    const html = `
      <script>const fake = '<a href="/from-js">JS</a>';</script>
      <nav>
        <a href="/impressum">Impressum</a>
        <a href="/kontakt#form" rel="nofollow">Kontakt</a>
        <a href="mailto:info@tierheim-berlin.de">Schreib uns</a>
        <a href="tel:+4930768880">Anrufen</a>
        <a href="https://www.instagram.com/tierheimberlin/" rel="me noopener" aria-label="Instagram"><svg><path/></svg></a>
        <a href="#top">Back to top</a>
        <a href="javascript:void(0)">Ignore</a>
      </nav>
    `;

    const links = extractLinks(html, 'https://tierheim-berlin.de/home');
    assert.deepEqual(links, [
      { href: 'https://tierheim-berlin.de/impressum', text: 'Impressum', rel: '' },
      { href: 'https://tierheim-berlin.de/kontakt', text: 'Kontakt', rel: 'nofollow' },
      { href: 'mailto:info@tierheim-berlin.de', text: 'Schreib uns', rel: '' },
      { href: 'tel:+4930768880', text: 'Anrufen', rel: '' },
      { href: 'https://www.instagram.com/tierheimberlin/', text: 'Instagram', rel: 'me noopener' },
    ]);
  });
});
