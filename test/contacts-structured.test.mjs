import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { extractEmails, extractPhones } from '../src/core/contacts.js';
import { extractJsonLd, extractStructured } from '../src/core/structured.js';
import { extractSocials } from '../src/core/socials.js';

describe('contacts.js extractEmails', () => {
  it('extracts mailto, plain text, obfuscated, and Cloudflare emails while ranking sameDomain role highest', () => {
    // Cloudflare XOR-encoded `vermittlung@tierheim-berlin.de` with key 0x2a
    const key = 0x2a;
    const target = 'vermittlung@tierheim-berlin.de';
    const cfHex =
      key.toString(16).padStart(2, '0') +
      [...target].map((ch) => (ch.charCodeAt(0) ^ key).toString(16).padStart(2, '0')).join('');

    const html = `
      <html><body>
        <a href="mailto:%20info@tierheim-berlin.de?subject=Anfrage">E-Mail</a>
        <a href="/cdn-cgi/l/email-protection" data-cfemail="${cfHex}">Protected</a>
        <p>Datenschutz: datenschutz@tierheim-berlin.de</p>
        <p>Leitung: anna.schmidt@tierheim-berlin.de</p>
        <p>Notfall: tierheim.notfall@gmx.de</p>
        <p>Obfuscated: kontakt [at] tierheim-berlin (dot) de</p>
      </body></html>
    `;
    const text = `
      Datenschutz: datenschutz@tierheim-berlin.de
      Leitung: anna.schmidt@tierheim-berlin.de
      Notfall: tierheim.notfall@gmx.de
      Obfuscated: kontakt [at] tierheim-berlin (dot) de
    `;

    const emails = extractEmails(html, text, 'https://www.tierheim-berlin.de/impressum');
    const byAddress = new Map(emails.map((e) => [e.email, e]));

    assert.equal(emails[0].email, 'info@tierheim-berlin.de');
    assert.equal(emails[0].kind, 'role');
    assert.equal(emails[0].sameDomain, true);

    assert.equal(byAddress.get('vermittlung@tierheim-berlin.de')?.kind, 'role');
    assert.equal(byAddress.get('kontakt@tierheim-berlin.de')?.kind, 'role');
    assert.equal(byAddress.get('anna.schmidt@tierheim-berlin.de')?.kind, 'personal');
    assert.equal(byAddress.get('anna.schmidt@tierheim-berlin.de')?.sameDomain, true);
    assert.equal(byAddress.get('tierheim.notfall@gmx.de')?.kind, 'freemail');
    assert.equal(byAddress.get('tierheim.notfall@gmx.de')?.sameDomain, false);

    // Primary outreach role must outrank compliance-only role and personal/freemail
    assert.ok(byAddress.get('info@tierheim-berlin.de').score > byAddress.get('datenschutz@tierheim-berlin.de').score);
    assert.ok(byAddress.get('info@tierheim-berlin.de').score > byAddress.get('anna.schmidt@tierheim-berlin.de').score);
    assert.ok(byAddress.get('anna.schmidt@tierheim-berlin.de').score > byAddress.get('tierheim.notfall@gmx.de').score);
  });

  it('filters out asset filenames, template domains, unattended mailboxes, and u003e artefacts', () => {
    const text = `
      hero@2x.png
      banner@3x.webp
      icon@2x.svg
      photo@1x.jpg
      bundle@2.css
      app@1.js
      abc123@sentry.io
      deadbeef0123456789abcdef01234567@o123.ingest.sentry.io
      contact@wixpress.com
      info@example.com
      info@example.org
      hello@yourdomain.com
      office@domain.com
      user@email.com
      test@real-shelter.de
      noreply@real-shelter.de
      no-reply@real-shelter.de
      donotreply@real-shelter.de
      mailer-daemon@real-shelter.de
      wordpress@real-shelter.de
      u003einfo@real-shelter.de
      kontakt@real-shelter.de.
    `;

    const emails = extractEmails('', text, 'real-shelter.de');
    assert.deepEqual(
      emails.map((e) => e.email),
      ['kontakt@real-shelter.de']
    );
  });
});

describe('contacts.js extractPhones', () => {
  it('extracts and normalizes German, Austrian, Swiss, UK, and US numbers with tel: priority and deduplication', () => {
    const html = `
      <a href="tel:+49%20(0)30%2076888-0">Anrufen</a>
      <p>Telefon: 030 / 76888-0</p>
      <p>Wien: +43 1 588 04 0</p>
      <p>Zürich: 0041 44 123 45 67</p>
      <p>London: +44 (0) 20 7946 0958</p>
      <p>San Francisco: (415) 555-0199</p>
    `;
    const text = `
      Telefon: 030 / 76888-0
      Wien: +43 1 588 04 0
      Zürich: 0041 44 123 45 67
      London: +44 (0) 20 7946 0958
      San Francisco: (415) 555-0199
    `;

    const phones = extractPhones(html, text, 'DE');
    assert.equal(phones[0].normalized, '+4930768880');
    assert.equal(phones[0].source, 'tel');
    assert.equal(phones[0].country, 'DE');

    const byNorm = new Map(phones.map((p) => [p.normalized, p]));
    // 030 / 76888-0 must deduplicate into +4930768880
    assert.equal(phones.length, 5);
    assert.equal(byNorm.get('+431588040')?.country, 'AT');
    assert.equal(byNorm.get('+41441234567')?.country, 'CH');
    assert.equal(byNorm.get('+442079460958')?.country, 'GB');
    assert.equal(byNorm.get('+14155550199')?.country, 'US');
  });

  it('enforces accurate UK numbering validation while keeping valid German 040/069/0171 numbers', () => {
    const ukText = `
      Valid London: 020 7946 0958
      Valid Edinburgh: 0131 496 0123
      Obsolete 0171: 0171 123 4567
      Unallocated 04: 0412 345 6789
      Unallocated 06: 0612 345 6789
      Truncated London: 020 7946 095
    `;
    const ukPhones = extractPhones('', ukText, 'GB');
    assert.deepEqual(
      ukPhones.map((p) => p.normalized),
      ['+442079460958', '+441314960123']
    );

    const deText = `
      Hamburg: 040 / 211 106 0
      Frankfurt: 069 423 005
      Mobil: 0171 9876543
    `;
    const dePhones = extractPhones('', deText, 'DE');
    assert.deepEqual(
      dePhones.map((p) => p.normalized),
      ['+49402111060', '+4969423005', '+491719876543']
    );
  });

  it('rejects VAT, IBAN, company reg, date ranges, short/long digits, and placeholders', () => {
    const noisyText = `
      Copyright 2020-2026 Tierheim Beispiel
      Stand: 12.04.2026 / 2026-04-12
      USt-IdNr: DE 123 456 789
      VAT no. 020 7946 0958
      Company reg: 01234567
      IBAN: DE89 3704 0044 0532 0130 00
      Spendenkonto: DE89 0044 0532 0130 00
      Short: 030 123
      Too long: +49 123456789012345678
      Placeholder: 0123 456 789
      Repeated: 0000 0000
      Price: 1234567 EUR
      Real contact, Tel: +49 30 76888-100
    `;

    const phones = extractPhones('', noisyText, 'DE');
    assert.deepEqual(
      phones.map((p) => p.normalized),
      ['+493076888100']
    );
  });

  it('does not swallow adjacent opening hours or clock times after a phone number', () => {
    const text = 'Tel: +49 30 123456 (14-16 Uhr) oder +49 30 654321 - 16:00 Uhr';
    const phones = extractPhones('', text, 'DE');
    assert.deepEqual(
      phones.map((p) => p.normalized),
      ['+4930123456', '+4930654321']
    );
  });

  it('rejects invalid +44 UK numbers even without defaultCountry and preserves national numbers without guessing', () => {
    const text = 'Bad UK: +44 171 123 4567, +44 412 345 6789, Good UK: +44 20 7946 0958, National: 030 / 123456';
    const phones = extractPhones('', text);
    assert.deepEqual(
      phones.map((p) => ({ normalized: p.normalized, country: p.country })),
      [
        { normalized: '+442079460958', country: 'GB' },
        { normalized: '030123456', country: null },
      ]
    );
  });
});

describe('structured.js extractJsonLd & extractStructured', () => {
  it('parses multiple JSON-LD blocks, flattens @graph, repairs trailing commas, and ignores broken blocks', () => {
    const html = `
      <script type="application/ld+json">{ invalid json !!!</script>
      <script type="application/ld+json; charset=utf-8">
        <![CDATA[
        {
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "WebSite", "@id": "https://tierheim-berlin.de/#website", "name": "Website" },
            {
              "@type": ["AnimalShelter", "NGO"],
              "@id": "https://tierheim-berlin.de/#org",
              "name": "Tierheim Berlin",
              "description": "Europas gr&ouml;&szlig;tes Tierheim",
              "url": "https://tierheim-berlin.de",
              "email": "mailto:info@tierheim-berlin.de",
              "telephone": "+49 30 76888-0",
              "address": { "@id": "https://tierheim-berlin.de/#addr" },
              "geo": { "@type": "GeoCoordinates", "latitude": "52.5748", "longitude": "13.5419" },
              "openingHoursSpecification": [
                {
                  "@type": "OpeningHoursSpecification",
                  "dayOfWeek": ["https://schema.org/Wednesday", "https://schema.org/Thursday"],
                  "opens": "13:00",
                  "closes": "16:00",
                }
              ],
              "sameAs": [
                "https://www.instagram.com/tierheimberlin/",
                "https://www.facebook.com/TierheimBerlin"
              ],
            },
            {
              "@type": "PostalAddress",
              "@id": "https://tierheim-berlin.de/#addr",
              "streetAddress": "Hausvaterweg 39",
              "addressLocality": "Berlin",
              "postalCode": "13057",
              "addressCountry": "DE"
            }
          ]
        }
        ]]>
      </script>
    `;

    const nodes = extractJsonLd(html);
    assert.equal(nodes.length, 3);

    const data = extractStructured(html, 'https://tierheim-berlin.de/');
    assert.equal(data.name, 'Tierheim Berlin');
    assert.deepEqual(data.types, ['AnimalShelter', 'NGO']);
    assert.equal(data.description, 'Europas größtes Tierheim');
    assert.equal(data.website, 'https://tierheim-berlin.de/');
    assert.deepEqual(data.emails, ['info@tierheim-berlin.de']);
    assert.deepEqual(data.phones, ['+49 30 76888-0']);
    assert.deepEqual(data.sameAs, [
      'https://www.instagram.com/tierheimberlin/',
      'https://www.facebook.com/TierheimBerlin',
    ]);
    assert.deepEqual(data.address, {
      street: 'Hausvaterweg 39',
      city: 'Berlin',
      region: null,
      postcode: '13057',
      country: 'DE',
      formatted: 'Hausvaterweg 39, Berlin, 13057, DE',
    });
    assert.deepEqual(data.geo, { lat: 52.5748, lon: 13.5419 });
    assert.deepEqual(data.openingHours, ['Wednesday,Thursday 13:00-16:00']);

    // Verify seamless handoff of sameAs to socials.js
    const socials = extractSocials('', 'https://tierheim-berlin.de/', data.sameAs);
    assert.deepEqual(socials.instagram, [
      { handle: 'tierheimberlin', url: 'https://instagram.com/tierheimberlin' },
    ]);
    assert.deepEqual(socials.facebook, ['https://facebook.com/TierheimBerlin']);
  });

  it('prefers primary business/shelter subtypes over generic Organization and falls back to <address>', () => {
    const html = `
      <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              { "@type": "Organization", "name": "Parent Holding Group" },
              {
                "@type": "DogRescueShelter",
                "name": "Pfotenhilfe München",
                "sameAs": "https://instagram.com/pfotenhilfe_muc"
              }
            ]
          }
        </script>
      </head>
      <body>
        <footer>
          <address>
            Riemer Straße 270<br>
            81829 München<br>
            Deutschland<br>
            Tel: 089 / 921 000 0
          </address>
        </footer>
      </body>
      </html>
    `;

    const data = extractStructured(html, 'https://pfotenhilfe-muc.de');
    assert.equal(data.name, 'Pfotenhilfe München');
    assert.deepEqual(data.sameAs, ['https://instagram.com/pfotenhilfe_muc']);
    assert.deepEqual(data.address, {
      street: 'Riemer Straße 270',
      city: 'München',
      region: null,
      postcode: '81829',
      country: 'Deutschland',
      formatted: 'Riemer Straße 270, 81829 München, Deutschland',
    });
  });

  it('supports HTML-escaped JSON-LD and UK/US <address> fallbacks', () => {
    const ukHtml = `
      <script type="application/ld+json">{&quot;@type&quot;:&quot;AnimalShelter&quot;,&quot;name&quot;:&quot;London Rescue&quot;}</script>
      <address>4 Battersea Park Road<br>London<br>SW8 4AA</address>
    `;
    const uk = extractStructured(ukHtml, 'https://londonrescue.org.uk');
    assert.equal(uk.name, 'London Rescue');
    assert.equal(uk.address?.street, '4 Battersea Park Road');
    assert.equal(uk.address?.city, 'London');
    assert.equal(uk.address?.postcode, 'SW8 4AA');

    const usHtml = '<address>201 Alabama Street<br>San Francisco, CA 94103</address>';
    const us = extractStructured(usHtml, 'https://sfrescue.org');
    assert.equal(us.address?.street, '201 Alabama Street');
    assert.equal(us.address?.city, 'San Francisco');
    assert.equal(us.address?.region, 'CA');
    assert.equal(us.address?.postcode, '94103');
  });
});
