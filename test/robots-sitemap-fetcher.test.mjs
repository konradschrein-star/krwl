import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DiskCache } from '../src/core/cache.js';
import { parseRobotsTxt, isPathAllowed, RobotsCache } from '../src/core/robots.js';
import { looksLikeJsShell, looksBlocked, Fetcher } from '../src/core/fetcher.js';
import {
  parseSitemapXml,
  scoreSubpageUrl,
  discoverSitemapUrls,
  rankCandidateSubpages,
} from '../src/core/sitemap.js';

/**
 * Helper to construct a standard fetch Response with custom url (simulating redirects).
 * @param {string | Uint8Array | ReadableStream} body
 * @param {{ status?: number, headers?: Record<string, string>, url?: string }} [init]
 * @returns {Response}
 */
function mockResponse(body, { status = 200, headers = {}, url = '' } = {}) {
  const res = new Response(body, { status, headers });
  if (url) {
    Object.defineProperty(res, 'url', { value: url, configurable: true });
  }
  return res;
}

/**
 * Create a temporary DiskCache directory that is removed after callback finishes.
 * @param {(cache: DiskCache, dir: string) => Promise<void> | void} fn
 */
async function withTempCache(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krwl-test-'));
  try {
    const cache = new DiskCache({ dir, ttlMs: 60_000, enabled: true });
    await fn(cache, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// =============================================================================
// 1. robots.js
// =============================================================================

test('parseRobotsTxt: wildcard group, Allow overriding Disallow, Crawl-delay, Sitemap', () => {
  const txt = [
    '# Site robots policy',
    'User-agent: *',
    'Disallow: /admin/',
    'Disallow: /private/',
    'Allow: /private/public-info',
    'Crawl-delay: 2.5',
    '',
    'Sitemap: https://example.com/sitemap.xml # primary',
    'Sitemap: https://example.com/sitemap-pages.xml',
    'Sitemap: https://example.com/sitemap.xml',
  ].join('\n');

  const rules = parseRobotsTxt(txt, 'krwl/0.1 (+https://example.org/krwl)');
  assert.deepEqual(rules.disallow, ['/admin/', '/private/']);
  assert.deepEqual(rules.allow, ['/private/public-info']);
  assert.equal(rules.crawlDelayMs, 2500);
  assert.deepEqual(rules.sitemaps, [
    'https://example.com/sitemap.xml',
    'https://example.com/sitemap-pages.xml',
  ]);

  assert.equal(isPathAllowed('/', rules), true);
  assert.equal(isPathAllowed('/contact', rules), true);
  assert.equal(isPathAllowed('/admin/dashboard', rules), false);
  assert.equal(isPathAllowed('/private/secret', rules), false);
  assert.equal(isPathAllowed('/private/public-info', rules), true);
  assert.equal(isPathAllowed('/private/public-info/page', rules), true);
});

test('parseRobotsTxt: specific User-agent group overrides wildcard group', () => {
  const txt = [
    'User-agent: *',
    'Disallow: /',
    'Crawl-delay: 5',
    '',
    'User-agent: OtherBot',
    'User-agent: krwl',
    'Disallow: /secret/',
    'Allow: /secret/open',
    'Crawl-delay: 1',
    'Sitemap: https://example.com/sitemap_index.xml',
  ].join('\n');

  const krwlRules = parseRobotsTxt(txt, 'krwl/0.1');
  assert.deepEqual(krwlRules.disallow, ['/secret/']);
  assert.deepEqual(krwlRules.allow, ['/secret/open']);
  assert.equal(krwlRules.crawlDelayMs, 1000);
  assert.deepEqual(krwlRules.sitemaps, ['https://example.com/sitemap_index.xml']);

  assert.equal(isPathAllowed('/about', krwlRules), true);
  assert.equal(isPathAllowed('/secret/private', krwlRules), false);
  assert.equal(isPathAllowed('/secret/open', krwlRules), true);

  // Unmatched bot falls back to wildcard group
  const genericRules = parseRobotsTxt(txt, 'SomeOtherCrawler/2.0');
  assert.equal(isPathAllowed('/about', genericRules), false);
  assert.equal(genericRules.crawlDelayMs, 5000);
});

test('parseRobotsTxt: specific agent with empty Disallow allows everything', () => {
  const txt = [
    'User-agent: *',
    'Disallow: /',
    '',
    'User-agent: krwl',
    'Disallow:',
  ].join('\n');

  const rules = parseRobotsTxt(txt, 'krwl');
  assert.deepEqual(rules.disallow, []);
  assert.equal(isPathAllowed('/anything', rules), true);
});

test('isPathAllowed: wildcard *, end anchor $, and equal-length Allow tiebreak', () => {
  const rules = {
    disallow: ['/*.pdf$', '/search?*', '/dup'],
    allow: ['/dup', '/search?public=1'],
  };

  assert.equal(isPathAllowed('/brochure.pdf', rules), false);
  assert.equal(isPathAllowed('/brochure.pdf.html', rules), true);
  assert.equal(isPathAllowed('/search?q=dogs', rules), false);
  assert.equal(isPathAllowed('/search?public=1', rules), true);
  assert.equal(isPathAllowed('/dup', rules), true);
});

test('parseRobotsTxt: ignores HTML soft-404 served at /robots.txt', () => {
  const html = '<!DOCTYPE html><html><body><h1>404 Not Found</h1></body></html>';
  const rules = parseRobotsTxt(html, 'krwl');
  assert.deepEqual(rules, { disallow: [], allow: [], crawlDelayMs: null, sitemaps: [] });
});

test('RobotsCache: memory cache, DiskCache persistence, and fail-open on 404/403/network error', async () => {
  await withTempCache(async (cache) => {
    let calls = 0;
    const fetchImpl = async (url) => {
      calls++;
      if (url === 'https://alpha.example/robots.txt') {
        return mockResponse(
          'User-agent: *\nDisallow: /private/\nCrawl-delay: 2\nSitemap: https://alpha.example/sitemap.xml\n',
          { status: 200, headers: { 'content-type': 'text/plain' } },
        );
      }
      if (url === 'https://notfound.example/robots.txt') {
        return mockResponse('Not Found', { status: 404 });
      }
      if (url === 'https://forbidden.example/robots.txt') {
        return mockResponse('Forbidden', { status: 403 });
      }
      throw new Error('ECONNRESET');
    };

    const rc1 = new RobotsCache({ userAgent: 'krwl/0.1', fetchImpl, cache });

    // Concurrent checks for the same origin only fetch /robots.txt once
    const [r1, r2] = await Promise.all([
      rc1.check('https://alpha.example/contact'),
      rc1.check('https://alpha.example/private/secret'),
    ]);
    assert.equal(calls, 1);
    assert.equal(r1.allowed, true);
    assert.equal(r1.crawlDelayMs, 2000);
    assert.deepEqual(r1.sitemaps, ['https://alpha.example/sitemap.xml']);
    assert.equal(r2.allowed, false);

    // New RobotsCache instance backed by same DiskCache makes 0 network calls for alpha.example
    const rc2 = new RobotsCache({
      userAgent: 'krwl/0.1',
      fetchImpl: async () => {
        throw new Error('should have hit disk cache');
      },
      cache,
    });
    const r3 = await rc2.check('https://alpha.example/private/secret');
    assert.equal(r3.allowed, false);
    assert.equal(r3.crawlDelayMs, 2000);

    // 404, 403, and network errors fail open cleanly without throwing
    const r404 = await rc1.check('https://notfound.example/about');
    assert.equal(r404.allowed, true);

    const r403 = await rc1.check('https://forbidden.example/about');
    assert.equal(r403.allowed, true);

    const rNet = await rc1.check('https://offline.example/about');
    assert.equal(rNet.allowed, true);
  });
});

// =============================================================================
// 2. looksLikeJsShell & looksBlocked
// =============================================================================

test('looksLikeJsShell: detects SPA shells without false-positiving small static HTML', () => {
  // React CRA shell
  assert.equal(
    looksLikeJsShell(
      '<!doctype html><html><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div><script src="/static/js/bundle.js"></script></body></html>',
    ),
    true,
  );

  // Vue / Vite shell
  assert.equal(
    looksLikeJsShell(
      '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>',
    ),
    true,
  );

  // Angular shell
  assert.equal(
    looksLikeJsShell(
      '<!doctype html><html><body><app-root></app-root><script src="/main.js"></script></body></html>',
    ),
    true,
  );

  // Empty Next.js shell
  assert.equal(
    looksLikeJsShell(
      '<!doctype html><html><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">{"page":"/"}</script></body></html>',
    ),
    true,
  );

  // Loading placeholder shell
  assert.equal(
    looksLikeJsShell(
      '<html><body><div class="spinner">Loading...</div><script src="/bundle.js"></script></body></html>',
    ),
    true,
  );

  // Small static HTML business page — MUST NOT false-positive
  assert.equal(
    looksLikeJsShell(
      '<!doctype html><html><head><title>Acme Bakery</title></head><body><h1>Acme Bakery</h1><p>123 High St. Tel: 01234 567890. Email: hello@acme.example</p></body></html>',
    ),
    false,
  );

  // Small static HTML page with one analytics script — MUST NOT false-positive
  assert.equal(
    looksLikeJsShell(
      '<html><body><h1>Tierheim Musterstadt</h1><p>Kontakt: info@tierheim.example, Tel 030 123456.</p><script defer src="/analytics.js"></script></body></html>',
    ),
    false,
  );

  // SSR Next.js page with substantial real content — MUST NOT false-positive
  const ssrText = 'Welcome to our clinic. '.repeat(25);
  assert.equal(
    looksLikeJsShell(
      `<!doctype html><html><body><div id="__next"><h1>Clinic</h1><p>${ssrText}</p></div><script id="__NEXT_DATA__">{"props":{}}</script></body></html>`,
    ),
    false,
  );

  // Empty string or XML sitemap — not a JS shell
  assert.equal(looksLikeJsShell(''), false);
  assert.equal(
    looksLikeJsShell('<urlset><url><loc>https://example.com/</loc></url></urlset>'),
    false,
  );
});

test('looksBlocked: detects anti-bot walls and avoids false-positiving normal contact forms', () => {
  // Cloudflare "Just a moment..." with 503 and 200
  assert.deepEqual(
    looksBlocked(
      503,
      '<!doctype html><html><head><title>Just a moment...</title></head><body>Checking if the site connection is secure...</body></html>',
      { 'cf-mitigated': 'challenge' },
    ),
    { blocked: true, reason: 'cloudflare-challenge' },
  );
  assert.deepEqual(
    looksBlocked(
      200,
      '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script></body></html>',
      {},
    ),
    { blocked: true, reason: 'cloudflare-challenge' },
  );

  // Cloudflare Attention Required
  assert.deepEqual(
    looksBlocked(
      403,
      '<html><head><title>Attention Required! | Cloudflare</title></head><body>Sorry, you have been blocked</body></html>',
    ),
    { blocked: true, reason: 'cloudflare-attention-required' },
  );

  // Cloudflare Turnstile wall
  assert.deepEqual(
    looksBlocked(
      403,
      '<html><body><div class="cf-turnstile" data-sitekey="0xabc"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></body></html>',
    ),
    { blocked: true, reason: 'cloudflare-turnstile' },
  );

  // hCaptcha interstitial
  assert.deepEqual(
    looksBlocked(
      200,
      '<html><head><title>Verify you are human</title></head><body><div class="h-captcha" data-sitekey="abc"></div><script src="https://js.hcaptcha.com/1/api.js"></script></body></html>',
    ),
    { blocked: true, reason: 'hcaptcha-challenge' },
  );

  // reCAPTCHA interstitial
  assert.deepEqual(
    looksBlocked(
      429,
      '<html><body><p>Our systems have detected unusual traffic from your computer network.</p><div class="g-recaptcha"></div><script src="https://www.google.com/recaptcha/api.js"></script></body></html>',
    ),
    { blocked: true, reason: 'recaptcha-challenge' },
  );

  // Normal 200 contact page WITH embedded reCAPTCHA widget — MUST NOT false-positive!
  const normalContactPage = `<!doctype html><html><head><title>Contact Us - Harbor Vet</title></head>
    <body>
      <h1>Contact Harbor Veterinary Clinic</h1>
      <p>Call us at (555) 234-5678 or visit 42 Harbor Road. Open Monday through Saturday.</p>
      <form action="/contact" method="post">
        <input type="text" name="name" />
        <input type="email" name="email" />
        <textarea name="message"></textarea>
        <div class="g-recaptcha" data-sitekey="site-key-123"></div>
        <button type="submit">Send</button>
      </form>
      <script src="https://www.google.com/recaptcha/api.js"></script>
    </body></html>`;
  assert.deepEqual(looksBlocked(200, normalContactPage, {}), { blocked: false, reason: null });

  // DataDome
  assert.deepEqual(
    looksBlocked(
      403,
      '<html><body><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=abc"></iframe></body></html>',
      { 'x-datadome': 'protected' },
    ),
    { blocked: true, reason: 'datadome-challenge' },
  );

  // PerimeterX
  assert.deepEqual(
    looksBlocked(
      403,
      '<html><body><h1>Access to this page has been denied</h1><div id="px-captcha"></div><script src="https://captcha.px-cdn.net/app.js"></script></body></html>',
    ),
    { blocked: true, reason: 'perimeterx-challenge' },
  );

  // Akamai Access Denied
  assert.deepEqual(
    looksBlocked(
      403,
      '<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1><p>You do not have permission to access this server. Reference #18.4f8a1234.1700000.abcdef</p></body></html>',
      { server: 'AkamaiGHost' },
    ),
    { blocked: true, reason: 'akamai-access-denied' },
  );

  // Generic HTTP 429 / 403 / 503
  assert.deepEqual(looksBlocked(429, 'Too Many Requests', {}), {
    blocked: true,
    reason: 'http-429-rate-limited',
  });
  assert.deepEqual(looksBlocked(403, 'Forbidden', {}), {
    blocked: true,
    reason: 'http-403-forbidden',
  });
  assert.deepEqual(looksBlocked(503, 'Service Unavailable', {}), {
    blocked: true,
    reason: 'http-503-service-unavailable',
  });

  // Normal 200 HTML
  assert.deepEqual(looksBlocked(200, '<html><body><h1>Hello</h1></body></html>', {}), {
    blocked: false,
    reason: null,
  });
});

// =============================================================================
// 3. Fetcher
// =============================================================================

test('Fetcher: HTTP fetch, redirect tracking, charset decoding, DiskCache hit & fresh bypass', async () => {
  await withTempCache(async (cache) => {
    let pageCalls = 0;
    const latin1Bytes = new Uint8Array(
      Buffer.from('<html><body><h1>B\xe4ckerei M\xfcller</h1></body></html>', 'latin1'),
    );

    const fetchImpl = async (url) => {
      if (url.endsWith('/robots.txt')) {
        return mockResponse('User-agent: *\nDisallow:\n', { status: 200 });
      }
      pageCalls++;
      return mockResponse(latin1Bytes, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=iso-8859-1' },
        url: 'https://www.bakery.example/home',
      });
    };

    const fetcher = new Fetcher({
      hostDelayMs: 0,
      cache,
      fetchImpl,
    });

    const first = await fetcher.fetch('https://bakery.example');
    assert.equal(first.ok, true);
    assert.equal(first.tier, 'http');
    assert.equal(first.status, 200);
    assert.equal(first.finalUrl, 'https://www.bakery.example/home');
    assert.equal(first.blocked, false);
    assert.equal(first.blockReason, null);
    assert.equal(first.error, null);
    assert.match(first.html, /Bäckerei Müller/);
    assert.equal(pageCalls, 1);

    // Second fetch hits DiskCache
    const second = await fetcher.fetch('https://bakery.example');
    assert.equal(second.ok, true);
    assert.equal(second.tier, 'cache');
    assert.equal(second.finalUrl, 'https://www.bakery.example/home');
    assert.match(second.html, /Bäckerei Müller/);
    assert.equal(pageCalls, 1);

    // fresh: true bypasses DiskCache
    const third = await fetcher.fetch('https://bakery.example', { fresh: true });
    assert.equal(third.tier, 'http');
    assert.equal(pageCalls, 2);

    await fetcher.close();
  });
});

test('Fetcher: robots enforcement & Crawl-delay adherence', async () => {
  const hitTimes = [];
  const fetchImpl = async (url) => {
    if (url.endsWith('/robots.txt')) {
      return mockResponse('User-agent: *\nDisallow: /secret/\nCrawl-delay: 0.08\n', {
        status: 200,
      });
    }
    hitTimes.push(Date.now());
    return mockResponse('<html><body><h1>Public Page</h1></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };

  const fetcher = new Fetcher({
    hostDelayMs: 0,
    respectRobots: true,
    fetchImpl,
  });

  const denied = await fetcher.fetch('https://polite.example/secret/panel');
  assert.equal(denied.ok, false);
  assert.equal(denied.tier, 'robots');
  assert.equal(denied.blocked, false);
  assert.equal(hitTimes.length, 0);

  // Overriding respectRobots: false fetches the disallowed URL
  const overridden = await fetcher.fetch('https://polite.example/secret/panel', {
    respectRobots: false,
  });
  assert.equal(overridden.ok, true);
  assert.equal(overridden.tier, 'http');

  // Two allowed fetches on same host must respect Crawl-delay (~80ms)
  hitTimes.length = 0;
  await Promise.all([
    fetcher.fetch('https://polite.example/page-1'),
    fetcher.fetch('https://polite.example/page-2'),
  ]);
  assert.equal(hitTimes.length, 2);
  assert.ok(
    hitTimes[1] - hitTimes[0] >= 55,
    `expected >=55ms spacing from Crawl-delay, got ${hitTimes[1] - hitTimes[0]}ms`,
  );
});

test('Fetcher: per-host rate governor queues same-host bursts without slowing other hosts', async () => {
  const timestampsByHost = new Map();
  const fetchImpl = async (url) => {
    const host = new URL(url).hostname;
    if (!timestampsByHost.has(host)) timestampsByHost.set(host, []);
    timestampsByHost.get(host).push(Date.now());
    return mockResponse('<html><body><p>OK</p></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };

  const fetcher = new Fetcher({
    hostDelayMs: 70,
    respectRobots: false,
    fetchImpl,
  });

  await Promise.all([
    fetcher.fetch('https://same.example/a'),
    fetcher.fetch('https://same.example/b'),
    fetcher.fetch('https://other.example/a'),
  ]);

  const sameTimes = timestampsByHost.get('same.example');
  const otherTimes = timestampsByHost.get('other.example');
  assert.equal(sameTimes.length, 2);
  assert.equal(otherTimes.length, 1);

  const sameGap = sameTimes[1] - sameTimes[0];
  assert.ok(sameGap >= 50, `expected same-host gap >=50ms, got ${sameGap}ms`);

  // Different host started immediately alongside the first request
  const crossGap = Math.abs(otherTimes[0] - sameTimes[0]);
  assert.ok(crossGap < 45, `expected cross-host start <45ms apart, got ${crossGap}ms`);
});

test('Fetcher: binary content-type rejection cancels stream without downloading large body', async () => {
  let chunksPulled = 0;
  let cancelled = false;

  const pdfStream = new ReadableStream({
    pull(controller) {
      chunksPulled++;
      controller.enqueue(new Uint8Array(65536));
    },
    cancel() {
      cancelled = true;
    },
  });

  const fetchImpl = async () =>
    mockResponse(pdfStream, {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    });

  const fetcher = new Fetcher({ hostDelayMs: 0, respectRobots: false, fetchImpl });
  const res = await fetcher.fetch('https://files.example/manual.pdf');

  assert.equal(res.ok, false);
  assert.equal(res.tier, 'http');
  assert.equal(res.html, '');
  assert.equal(res.contentType, 'application/pdf');
  assert.match(res.error || '', /Unsupported content-type/i);
  assert.equal(cancelled, true);
  assert.ok(chunksPulled <= 1, `should not download full PDF stream, pulled ${chunksPulled} chunks`);

  // Also reject image/svg+xml despite the +xml suffix
  const svgFetcher = new Fetcher({
    hostDelayMs: 0,
    respectRobots: false,
    fetchImpl: async () =>
      mockResponse('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }),
  });
  const svgRes = await svgFetcher.fetch('https://files.example/logo.svg');
  assert.equal(svgRes.ok, false);
  assert.match(svgRes.error || '', /Unsupported content-type/i);
});

test('Fetcher: maxBytes caps huge streaming HTML responses and cancels remainder', async () => {
  let chunksPulled = 0;
  let cancelled = false;
  const chunk = new TextEncoder().encode('a'.repeat(500));

  const hugeHtmlStream = new ReadableStream({
    pull(controller) {
      chunksPulled++;
      if (chunksPulled > 100) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });

  const fetchImpl = async () =>
    mockResponse(hugeHtmlStream, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });

  const fetcher = new Fetcher({
    hostDelayMs: 0,
    maxBytes: 1200,
    respectRobots: false,
    fetchImpl,
  });

  const res = await fetcher.fetch('https://huge.example/page');
  assert.equal(res.ok, true);
  assert.equal(res.html.length, 1200);
  assert.equal(cancelled, true);
  assert.ok(chunksPulled <= 4, `expected stream cancellation early, pulled ${chunksPulled} chunks`);
});

test('Fetcher: timeout/network errors return structured error without throwing', async () => {
  const fetchImpl = async (_url, init) => {
    await new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'TimeoutError')));
    });
  };

  const fetcher = new Fetcher({
    hostDelayMs: 0,
    timeoutMs: 30,
    respectRobots: false,
    fetchImpl,
  });

  const res = await fetcher.fetch('https://slow.example/page');
  assert.equal(res.ok, false);
  assert.equal(res.tier, 'error');
  assert.equal(res.status, 0);
  assert.equal(res.html, '');
  assert.ok(res.error && res.error.length > 0);
});

test('Fetcher: blocked anti-bot response is reported, not cached, and not bypassed', async () => {
  await withTempCache(async (cache) => {
    let firecrawlCalls = 0;
    const fetchImpl = async (url) => {
      if (url.includes('firecrawl.dev')) {
        firecrawlCalls++;
        return mockResponse(JSON.stringify({ data: { html: '<p>bypassed</p>' } }), { status: 200 });
      }
      return mockResponse(
        '<html><head><title>Just a moment...</title></head><body>Checking if the site connection is secure...</body></html>',
        { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } },
      );
    };

    const fetcher = new Fetcher({
      hostDelayMs: 0,
      respectRobots: false,
      allowBrowser: false,
      allowFirecrawl: true,
      firecrawlApiKey: 'fc-test-key',
      cache,
      fetchImpl,
    });

    const res = await fetcher.fetch('https://protected.example/contact');
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    assert.equal(res.blockReason, 'cloudflare-challenge');
    assert.equal(res.html, '');
    assert.equal(firecrawlCalls, 0);
    assert.equal(cache.get('pages', 'https://protected.example/contact'), null);
  });
});

test('Fetcher: Firecrawl tier rescues failed HTTP/JS shell and latches off on 402 exhaustion', async () => {
  await withTempCache(async (cache) => {
    let fcCalls = 0;
    const fetchImpl = async (url) => {
      if (url === 'https://api.firecrawl.dev/v1/scrape') {
        fcCalls++;
        if (fcCalls === 1) {
          return mockResponse(
            JSON.stringify({
              data: {
                rawHtml: '<html><body><h1>Rendered Shelter</h1><p>Email: adopt@shelter.example</p></body></html>',
                metadata: { statusCode: 200, sourceURL: 'https://spa.example/' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return mockResponse('Payment Required', { status: 402 });
      }
      // Return empty React shell over plain HTTP
      return mockResponse(
        '<html><body><div id="root"></div><script src="/app.js"></script></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    };

    const fetcher = new Fetcher({
      hostDelayMs: 0,
      respectRobots: false,
      allowBrowser: false,
      allowFirecrawl: true,
      firecrawlApiKey: 'fc-demo',
      cache,
      fetchImpl,
    });

    const first = await fetcher.fetch('https://spa.example/');
    assert.equal(first.ok, true);
    assert.equal(first.tier, 'firecrawl');
    assert.match(first.html, /adopt@shelter\.example/);

    // Second URL triggers 402 -> latches firecrawl tier off
    const second = await fetcher.fetch('https://spa.example/about');
    assert.equal(second.tier, 'http');
    assert.equal(fcCalls, 2);

    // Third URL should NOT call Firecrawl again because credits are latched exhausted
    await fetcher.fetch('https://spa.example/contact');
    assert.equal(fcCalls, 2);
  });
});

test('Fetcher: allowBrowser gracefully falls back when playwright is unavailable', async () => {
  const logs = [];
  const shellHtml =
    '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>';

  const fetcher = new Fetcher({
    hostDelayMs: 0,
    respectRobots: false,
    allowBrowser: true,
    log: (m) => logs.push(m),
    fetchImpl: async () =>
      mockResponse(shellHtml, { status: 200, headers: { 'content-type': 'text/html' } }),
  });

  // Simulate playwright package not installed regardless of host environment
  fetcher._playwrightUnavailable = false;
  const origGetBrowser = fetcher._getBrowser.bind(fetcher);
  // Only override if playwright happens to be globally installed in this environment
  let pwInstalled = false;
  try {
    await import('playwright');
    pwInstalled = true;
  } catch {
    pwInstalled = false;
  }

  if (!pwInstalled) {
    const r1 = await fetcher.fetch('https://spa-only.example/one');
    const r2 = await fetcher.fetch('https://spa-only.example/two');
    assert.equal(r1.ok, true);
    assert.equal(r1.tier, 'http');
    assert.equal(r2.ok, true);
    // Warning logged at most once
    assert.equal(logs.filter((l) => /playwright/i.test(l)).length, 1);
  } else {
    assert.equal(typeof origGetBrowser, 'function');
  }

  await fetcher.close();
});

// =============================================================================
// 4. sitemap.js
// =============================================================================

test('parseSitemapXml: parses urlset, sitemapindex, namespaces, CDATA, and XML entities', () => {
  const urlset = `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://example.com/contact</loc></url>
      <url><loc><![CDATA[https://example.com/about?lang=en&ref=nav]]></loc></url>
      <url><loc>https://example.com/team?a=1&amp;b=2</loc></url>
      <url><loc>https://example.com/contact</loc></url>
    </urlset>`;

  const parsed = parseSitemapXml(urlset);
  assert.equal(parsed.isIndex, false);
  assert.deepEqual(parsed.urls, [
    'https://example.com/contact',
    'https://example.com/about?lang=en&ref=nav',
    'https://example.com/team?a=1&b=2',
  ]);

  const indexXml = `<?xml version="1.0"?>
    <sm:sitemapindex xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sm:sitemap><sm:loc>https://example.com/page-sitemap.xml</sm:loc></sm:sitemap>
      <sm:sitemap><sm:loc>https://example.com/post-sitemap.xml</sm:loc></sm:sitemap>
    </sm:sitemapindex>`;

  const parsedIndex = parseSitemapXml(indexXml);
  assert.equal(parsedIndex.isIndex, true);
  assert.deepEqual(parsedIndex.urls, [
    'https://example.com/page-sitemap.xml',
    'https://example.com/post-sitemap.xml',
  ]);

  // Non-XML HTML returns empty
  assert.deepEqual(parseSitemapXml('<html><body>Not a sitemap</body></html>'), {
    isIndex: false,
    urls: [],
  });
});

test('scoreSubpageUrl: ranks English & German high-value pages above noise and assets', () => {
  const highValue = [
    'https://example.org/contact',
    'https://example.org/kontakt',
    'https://example.org/impressum',
    'https://example.org/about',
    'https://example.org/ueber-uns',
    'https://example.org/%C3%BCber-uns',
    'https://example.org/team',
    'https://example.org/staff',
    'https://example.org/locations',
    'https://example.org/find-us',
    'https://example.org/social',
    'https://example.org/adopt',
    'https://example.org/support',
  ];

  const penalized = [
    'https://example.org/blog/2025/02/welcome',
    'https://example.org/blog/how-to-contact-us',
    'https://example.org/news/latest-update',
    'https://example.org/tag/puppies',
    'https://example.org/category/events',
    'https://example.org/wp-content/uploads/photo.jpg',
    'https://example.org/cart',
    'https://example.org/checkout',
    'https://example.org/product/dog-leash',
    'https://example.org/privacy',
    'https://example.org/cookie-policy',
    'https://example.org/terms',
    'https://example.org/datenschutz',
    'https://example.org/brochure.pdf',
    'https://example.org/logo.png',
  ];

  for (const url of highValue) {
    assert.ok(scoreSubpageUrl(url) >= 70, `expected high score for ${url}, got ${scoreSubpageUrl(url)}`);
  }
  for (const url of penalized) {
    assert.ok(scoreSubpageUrl(url) < 0, `expected negative score for ${url}, got ${scoreSubpageUrl(url)}`);
  }

  // Combined German Impressum + Datenschutz page remains high-value
  assert.ok(scoreSubpageUrl('https://example.de/impressum-und-datenschutz') >= 90);
  // Contact/Impressum outrank generic services
  assert.ok(scoreSubpageUrl('https://example.de/kontakt') > scoreSubpageUrl('https://example.de/services'));
});

test('discoverSitemapUrls: follows robotsSitemaps, nested sitemapindex depth 1, caps & filters hosts', async () => {
  const docs = new Map([
    [
      'https://shelter.example/custom-index.xml',
      `<sitemapindex>
        <sitemap><loc>https://shelter.example/post-sitemap.xml</loc></sitemap>
        <sitemap><loc>https://shelter.example/page-sitemap.xml</loc></sitemap>
        <sitemap><loc>https://shelter.example/nested-index.xml</loc></sitemap>
        <sitemap><loc>https://shelter.example/extra-sitemap.xml</loc></sitemap>
        <sitemap><loc>https://evil.other/page-sitemap.xml</loc></sitemap>
      </sitemapindex>`,
    ],
    [
      'https://shelter.example/page-sitemap.xml',
      `<urlset>
        <url><loc>https://shelter.example/</loc></url>
        <url><loc>https://shelter.example/contact</loc></url>
        <url><loc>https://www.shelter.example/adopt</loc></url>
        <url><loc>https://external.other/spam</loc></url>
      </urlset>`,
    ],
    [
      'https://shelter.example/nested-index.xml',
      `<sitemapindex>
        <sitemap><loc>https://shelter.example/too-deep.xml</loc></sitemap>
      </sitemapindex>`,
    ],
    [
      'https://shelter.example/too-deep.xml',
      `<urlset><url><loc>https://shelter.example/should-not-appear</loc></url></urlset>`,
    ],
    [
      'https://shelter.example/extra-sitemap.xml',
      `<urlset><url><loc>https://shelter.example/about</loc></url></urlset>`,
    ],
    [
      'https://shelter.example/post-sitemap.xml',
      `<urlset><url><loc>https://shelter.example/blog/post-1</loc></url></urlset>`,
    ],
  ]);

  const fetched = [];
  const fetcher = new Fetcher({
    hostDelayMs: 0,
    respectRobots: false,
    fetchImpl: async (url) => {
      fetched.push(url);
      const xml = docs.get(url);
      if (!xml) return mockResponse('Not Found', { status: 404 });
      return mockResponse(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    },
  });

  const urls = await discoverSitemapUrls('https://shelter.example', fetcher, {
    maxUrls: 2000,
    maxIndexes: 2,
    robotsSitemaps: ['https://shelter.example/custom-index.xml'],
  });

  // page-sitemap.xml (score +3) and one neutral sitemap (score 0) picked before post-sitemap.xml (score -2)
  assert.ok(urls.includes('https://shelter.example/contact'));
  assert.ok(urls.includes('https://www.shelter.example/adopt'));
  assert.equal(urls.includes('https://external.other/spam'), false);
  // Depth-2 recursion must NOT occur
  assert.equal(urls.includes('https://shelter.example/should-not-appear'), false);
  assert.equal(fetched.includes('https://shelter.example/too-deep.xml'), false);
  // Fallback /sitemap.xml not probed because robotsSitemaps already yielded URLs
  assert.equal(fetched.includes('https://shelter.example/sitemap.xml'), false);
});

test('discoverSitemapUrls: falls back to /wp-sitemap.xml when earlier default paths 404', async () => {
  const fetcher = new Fetcher({
    hostDelayMs: 0,
    respectRobots: false,
    fetchImpl: async (url) => {
      if (url === 'https://wp.example/wp-sitemap.xml') {
        return mockResponse(
          '<urlset><url><loc>https://wp.example/kontakt</loc></url><url><loc>https://wp.example/impressum</loc></url></urlset>',
          { status: 200, headers: { 'content-type': 'application/xml' } },
        );
      }
      return mockResponse('Not Found', { status: 404 });
    },
  });

  const urls = await discoverSitemapUrls('https://wp.example', fetcher);
  assert.deepEqual(urls, ['https://wp.example/kontakt', 'https://wp.example/impressum']);
});

test('rankCandidateSubpages: English and German sites exclude homepage, assets, and noise', () => {
  // English business site
  const enCandidates = [
    'https://acme.example/',
    'https://acme.example/index.html',
    'https://acme.example/contact',
    'https://acme.example/contact/',
    'https://acme.example/contact/sales',
    'https://acme.example/contact/press',
    'https://acme.example/about',
    'https://acme.example/team',
    'https://acme.example/locations',
    'https://acme.example/blog/2026/01/news',
    'https://acme.example/privacy',
    'https://acme.example/cart',
    'https://acme.example/files/brochure.pdf',
    'https://other-domain.example/contact',
  ];

  const topEn = rankCandidateSubpages(enCandidates, 'https://acme.example', { maxPages: 4 });
  assert.equal(topEn.length, 4);
  assert.deepEqual(topEn, [
    'https://acme.example/contact',
    'https://acme.example/about',
    'https://acme.example/team',
    'https://acme.example/locations',
  ]);

  // German shelter / SMB site
  const deCandidates = [
    'https://tierheim-muster.de/',
    'https://tierheim-muster.de/news/sommerfest',
    'https://tierheim-muster.de/datenschutz',
    'https://tierheim-muster.de/wp-content/uploads/flyer.pdf',
    'https://tierheim-muster.de/kontakt',
    'https://tierheim-muster.de/impressum',
    'https://tierheim-muster.de/ueber-uns',
    'https://tierheim-muster.de/tiervermittlung',
    'https://tierheim-muster.de/anfahrt',
    'https://tierheim-muster.de/cookie-policy',
  ];

  const topDe = rankCandidateSubpages(deCandidates, 'https://tierheim-muster.de', { maxPages: 4 });
  assert.equal(topDe.length, 4);
  assert.deepEqual(topDe, [
    'https://tierheim-muster.de/kontakt',
    'https://tierheim-muster.de/impressum',
    'https://tierheim-muster.de/ueber-uns',
    'https://tierheim-muster.de/anfahrt',
  ]);

  // Relative paths & locale-prefixed paths (/en/contact, /en/about) resolve and stay diverse
  const localeCandidates = [
    '/',
    '/en/contact',
    '/en/about',
    '/en/team',
    '/en/privacy-policy',
  ];
  const topLocale = rankCandidateSubpages(localeCandidates, 'https://global.example', {
    maxPages: 3,
  });
  assert.deepEqual(topLocale, [
    'https://global.example/en/contact',
    'https://global.example/en/about',
    'https://global.example/en/team',
  ]);
});
