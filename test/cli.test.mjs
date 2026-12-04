import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli/commands.js';
import { parseArgv } from '../src/cli/args.js';

/**
 * Spin up a local mock animal-shelter website with robots.txt, sitemap.xml,
 * homepage, /kontakt, and /impressum so we test the full pipeline end-to-end
 * over real HTTP with zero external network dependency.
 */
function createTestServer() {
  const routes = new Map([
    [
      '/robots.txt',
      {
        type: 'text/plain; charset=utf-8',
        body: 'User-agent: *\nAllow: /\nDisallow: /private/\nSitemap: {{ORIGIN}}/sitemap.xml\n',
      },
    ],
    [
      '/sitemap.xml',
      {
        type: 'application/xml; charset=utf-8',
        body: `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>{{ORIGIN}}/</loc></url>
  <url><loc>{{ORIGIN}}/kontakt</loc></url>
  <url><loc>{{ORIGIN}}/impressum</loc></url>
  <url><loc>{{ORIGIN}}/blog/adoption-day</loc></url>
</urlset>`,
      },
    ],
    [
      '/',
      {
        type: 'text/html; charset=utf-8',
        body: `<!doctype html>
<html lang="de">
<head>
  <title>Tierheim Sonnenschein e.V. | Startseite</title>
  <meta name="description" content="Hunde- und Tierschutzverein im Herzen Berlins.">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "AnimalShelter",
    "name": "Tierheim Sonnenschein e.V.",
    "address": {
      "@type": "PostalAddress",
      "streetAddress": "Tiergartenstr. 12",
      "addressLocality": "Berlin",
      "postalCode": "10785",
      "addressCountry": "DE"
    },
    "sameAs": [
      "https://www.instagram.com/tierheim_sonnenschein/?igsh=abc123",
      "https://www.facebook.com/tierheimsonnenschein"
    ]
  }
  </script>
</head>
<body>
  <header><a href="/kontakt">Kontakt</a> <a href="/impressum">Impressum</a></header>
  <main><h1>Willkommen beim Tierheim Sonnenschein</h1></main>
  <footer>
    <a href="https://instagram.com/p/C999999/">Recent Post</a>
    <a href="https://www.tiktok.com/@tierheim_sonnenschein">TikTok</a>
  </footer>
</body>
</html>`,
      },
    ],
    [
      '/kontakt',
      {
        type: 'text/html; charset=utf-8',
        body: `<!doctype html>
<html lang="de">
<head><title>Kontakt | Tierheim Sonnenschein</title></head>
<body>
  <p>Schreiben Sie uns: <a href="mailto:vermittlung@tierheim-sonnenschein.de">vermittlung@tierheim-sonnenschein.de</a></p>
  <p>Telefon: <a href="tel:+493012345678">+49 30 12345678</a></p>
</body>
</html>`,
      },
    ],
    [
      '/impressum',
      {
        type: 'text/html; charset=utf-8',
        body: `<!doctype html>
<html lang="de">
<head><title>Impressum | Tierheim Sonnenschein</title></head>
<body>
  <p>Allgemeine Anfragen: info@tierheim-sonnenschein.de</p>
  <p>Folge uns auf Instagram: <a href="https://instagram.com/tierheim_sonnenschein/">@tierheim_sonnenschein</a></p>
</body>
</html>`,
      },
    ],
  ]);

  let origin = '';
  const server = http.createServer((req, res) => {
    const reqPath = new URL(req.url || '/', origin).pathname;
    const hit = routes.get(reqPath);
    if (!hit) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': hit.type });
    res.end(hit.body.replaceAll('{{ORIGIN}}', origin));
  });

  return {
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      origin = `http://127.0.0.1:${addr.port}`;
      return origin;
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('CLI arg parser & end-to-end pipeline', () => {
  const srv = createTestServer();
  let origin = '';
  let tmpDir = '';

  before(async () => {
    origin = await srv.start();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krwl-cli-test-'));
  });

  after(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses flags, short flags, equals syntax, and negated booleans', () => {
    const parsed = parseArgv([
      'run',
      '--query=animal_shelter',
      '--in',
      'Berlin, Germany',
      '-n',
      '25',
      '--no-robots',
      '--has-instagram',
    ]);
    assert.equal(parsed.command, 'run');
    assert.equal(parsed.flags.query, 'animal_shelter');
    assert.equal(parsed.flags.in, 'Berlin, Germany');
    assert.equal(parsed.flags.limit, '25');
    assert.equal(parsed.flags.robots, false);
    assert.equal(parsed.flags['has-instagram'], true);
  });

  it('renders help and version cleanly', async () => {
    const out = [];
    const code1 = await runCli(['--help'], { stdout: (s) => out.push(s), stderr: () => {} });
    assert.equal(code1, 0);
    assert.match(out.join('\n'), /krwl v0\.1\.0/);
    assert.match(out.join('\n'), /dog shelters/i);

    const ver = [];
    const code2 = await runCli(['--version'], { stdout: (s) => ver.push(s), stderr: () => {} });
    assert.equal(code2, 0);
    assert.match(ver[0], /^krwl \d+\.\d+\.\d+/);
  });

  it('inspects a live local site across homepage + /kontakt + /impressum and extracts Instagram, emails & phones', async () => {
    const out = [];
    const code = await runCli(
      ['inspect', origin, '--delay', '10', '--no-cache', '--json', '--country', 'DE'],
      { stdout: (s) => out.push(s), stderr: () => {} },
    );
    assert.equal(code, 0);
    const data = JSON.parse(out.join('\n'));
    assert.equal(data.status, 'enriched');
    assert.equal(data.name, 'Tierheim Sonnenschein e.V.');
    assert.equal(data.city, 'Berlin');
    assert.equal(data.postcode, '10785');
    assert.equal(data.enrichment.instagram_handle, 'tierheim_sonnenschein');
    assert.equal(data.enrichment.instagram_url, 'https://instagram.com/tierheim_sonnenschein');
    assert.ok(data.enrichment.emails.includes('vermittlung@tierheim-sonnenschein.de'));
    assert.ok(data.enrichment.emails.includes('info@tierheim-sonnenschein.de'));
    assert.ok(data.enrichment.phones.includes('+493012345678'));
    assert.ok(data.enrichment.pages_crawled >= 3);
  });

  it('runs import -> enrich -> suppress -> stats -> export end-to-end', async () => {
    const seedFile = path.join(tmpDir, 'seeds.txt');
    const dbPath = path.join(tmpDir, 'test.db');
    const csvOut = path.join(tmpDir, 'out', 'shelters.csv');
    fs.writeFileSync(seedFile, `${origin}\n`, 'utf8');

    const logs = [];
    const run = (args) =>
      runCli(args, {
        stdout: (s) => logs.push(s),
        stderr: () => {},
      });

    assert.equal(await run(['import', seedFile, '--db', dbPath]), 0);
    assert.equal(await run(['enrich', '--db', dbPath, '--delay', '10', '--no-cache']), 0);

    // Suppress one of the two emails and confirm it disappears from export while the other stays
    assert.equal(await run(['suppress', 'add', 'email', 'info@tierheim-sonnenschein.de', '--db', dbPath]), 0);

    const statsOut = [];
    assert.equal(
      await runCli(['stats', '--db', dbPath, '--json'], {
        stdout: (s) => statsOut.push(s),
        stderr: () => {},
      }),
      0,
    );
    const stats = JSON.parse(statsOut.join('\n'));
    assert.equal(stats.total, 1);
    assert.equal(stats.withInstagram, 1);
    assert.equal(stats.withEmail, 1);
    assert.equal(stats.withPhone, 1);
    assert.equal(stats.suppressions, 1);

    assert.equal(await run(['export', '--db', dbPath, '--out', csvOut, '--has-instagram']), 0);
    assert.ok(fs.existsSync(csvOut));
    const csv = fs.readFileSync(csvOut, 'utf8');
    assert.match(csv, /@tierheim_sonnenschein/);
    assert.match(csv, /https:\/\/instagram\.com\/tierheim_sonnenschein/);
    assert.match(csv, /vermittlung@tierheim-sonnenschein\.de/);
    assert.doesNotMatch(csv, /info@tierheim-sonnenschein\.de/);
  });
});
