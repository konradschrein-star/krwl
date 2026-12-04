import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractSocials,
  normalizeSocialUrl,
  extractInstagramHandle,
} from '../src/core/socials.js';

describe('socials.js extractInstagramHandle', () => {
  it('extracts canonical handle and URL from varied Instagram URL formats', () => {
    assert.deepEqual(
      extractInstagramHandle('https://www.instagram.com/TierheimBerlin/?igsh=MzRlODBiNWFlZA==&hl=de'),
      { handle: 'tierheimberlin', url: 'https://instagram.com/tierheimberlin' }
    );
    assert.deepEqual(
      extractInstagramHandle('instagram.com/tierheim_muenchen.ev/'),
      { handle: 'tierheim_muenchen.ev', url: 'https://instagram.com/tierheim_muenchen.ev' }
    );
    assert.deepEqual(
      extractInstagramHandle('https://instagram.com/_u/paws.rescue_uk'),
      { handle: 'paws.rescue_uk', url: 'https://instagram.com/paws.rescue_uk' }
    );
    assert.deepEqual(
      extractInstagramHandle('https://www.instagram.com/@tierheim.koeln'),
      { handle: 'tierheim.koeln', url: 'https://instagram.com/tierheim.koeln' }
    );
  });

  it('extracts Instagram handles from explicit text mentions and standalone @handles', () => {
    assert.deepEqual(
      extractInstagramHandle('Folge uns auf Instagram: @tierheimberlin für neue Hunde!'),
      { handle: 'tierheimberlin', url: 'https://instagram.com/tierheimberlin' }
    );
    assert.deepEqual(
      extractInstagramHandle('IG: @dog_shelter.berlin'),
      { handle: 'dog_shelter.berlin', url: 'https://instagram.com/dog_shelter.berlin' }
    );
    assert.deepEqual(
      extractInstagramHandle('@battersea'),
      { handle: 'battersea', url: 'https://instagram.com/battersea' }
    );
  });

  it('rejects non-profile Instagram paths, invalid handle charsets, and emails', () => {
    const rejected = [
      'https://www.instagram.com/p/C8abc123XYZ/',
      'https://www.instagram.com/reel/C8abc123XYZ/',
      'https://www.instagram.com/reels/C8abc123XYZ/',
      'https://www.instagram.com/tv/C8abc123XYZ/',
      'https://www.instagram.com/stories/tierheimberlin/123456789/',
      'https://www.instagram.com/explore/tags/tierschutz/',
      'https://www.instagram.com/accounts/login/',
      'https://www.instagram.com/direct/inbox/',
      'https://www.instagram.com/legal/privacy/',
      'https://www.instagram.com/about/us/',
      'https://www.instagram.com/developer/',
      'https://www.instagram.com/sharer.php',
      'https://www.instagram.com/share',
      'https://www.instagram.com/embed.js',
      'https://www.instagram.com/static/images/logo.png',
      'https://www.instagram.com/oauth/authorize',
      'https://www.instagram.com/tierheimberlin/p/C8abc123/',
      'https://l.instagram.com/?u=https%3A%2F%2Fexample.com',
      'https://instagram.com/bad..handle',
      'https://instagram.com/trailing.',
      'https://instagram.com/.leading',
      'https://instagram.com/this_handle_is_definitely_longer_than_thirty_chars',
      'info@tierheimberlin.de',
      'plain text without any handle',
    ];

    for (const input of rejected) {
      assert.equal(extractInstagramHandle(input), null, `expected null for: ${input}`);
    }
  });
});

describe('socials.js normalizeSocialUrl', () => {
  it('normalizes Facebook, LinkedIn, X, TikTok, YouTube, Threads, and WhatsApp profiles', () => {
    assert.deepEqual(
      normalizeSocialUrl('https://www.facebook.com/TierheimBerlin/?fref=ts'),
      { platform: 'facebook', url: 'https://facebook.com/TierheimBerlin', handle: 'tierheimberlin' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://www.facebook.com/profile.php?id=100064582910234&sk=about'),
      { platform: 'facebook', url: 'https://facebook.com/profile.php?id=100064582910234', handle: '100064582910234' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://de.linkedin.com/company/tierschutz-berlin/about/?trk=public'),
      { platform: 'linkedin', url: 'https://linkedin.com/company/tierschutz-berlin', handle: 'tierschutz-berlin' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://twitter.com/Tierheim_Berlin?lang=de'),
      { platform: 'x', url: 'https://x.com/tierheim_berlin', handle: 'tierheim_berlin' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://www.tiktok.com/@tierheimberlin/video/7301234567890123?is_from_webapp=1'),
      { platform: 'tiktok', url: 'https://tiktok.com/@tierheimberlin', handle: 'tierheimberlin' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://www.youtube.com/@TierheimBerlin/videos'),
      { platform: 'youtube', url: 'https://youtube.com/@tierheimberlin', handle: 'tierheimberlin' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://www.youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw'),
      { platform: 'youtube', url: 'https://youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw', handle: 'UC_x5XG1OV2P6uZZ5FSM9Ttw' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://www.threads.com/@tierheimberlin?hl=de'),
      { platform: 'threads', url: 'https://threads.net/@tierheimberlin', handle: 'tierheimberlin' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://api.whatsapp.com/send?phone=4930768880&text=Hallo'),
      { platform: 'whatsapp', url: 'https://wa.me/4930768880', handle: '4930768880' }
    );
    assert.deepEqual(
      normalizeSocialUrl('https://wa.me/+49-30-768880'),
      { platform: 'whatsapp', url: 'https://wa.me/4930768880', handle: '4930768880' }
    );
  });

  it('excludes share buttons, widgets, tweets, watch pages, and non-profile URLs', () => {
    const junk = [
      'https://www.facebook.com/sharer/sharer.php?u=https://example.de',
      'https://www.facebook.com/plugins/like.php?href=https://example.de',
      'https://www.facebook.com/events/123456789/',
      'https://www.facebook.com/watch/?v=12345',
      'https://twitter.com/intent/tweet?text=Hello',
      'https://x.com/tierheimberlin/status/1800000000000000000',
      'https://x.com/hashtag/tierschutz',
      'https://www.linkedin.com/sharing/share-offsite/?url=https://example.de',
      'https://www.linkedin.com/feed/',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
      'https://www.youtube.com/shorts/abc123',
      'https://api.whatsapp.com/send?text=Check%20this%20out',
      'https://example.com/about',
    ];

    for (const url of junk) {
      assert.equal(normalizeSocialUrl(url), null, `expected null for junk URL: ${url}`);
    }
  });
});

describe('socials.js extractSocials', () => {
  it('harvests, deduplicates, filters CMS noise, and ranks primary brand profiles first', () => {
    const html = `
      <html>
      <head>
        <meta name="twitter:site" content="@wix">
        <meta name="twitter:creator" content="@TierheimBerlin">
      </head>
      <body>
        <main>
          <p>Besuche uns auf instagram.com/partner_agency oder Instagram: @tierheimberlin</p>
          <a href="https://www.instagram.com/partner_agency/">Partner</a>
          <a href="https://www.instagram.com/p/C99999/">Beitrag</a>
          <a href="https://www.facebook.com/sharer.php?u=https://tierheim-berlin.de">Teilen</a>
        </main>
        <footer>
          <a href="https://www.instagram.com/TierheimBerlin/?igsh=abc" rel="me">Instagram</a>
          <a href="https://www.facebook.com/TierheimBerlin/">Facebook</a>
          <a href="https://www.tiktok.com/@tierheimberlin/video/987654321">TikTok</a>
          <a href="https://www.threads.net/@tierheimberlin">Threads</a>
          <a href="https://www.youtube.com/@tierheimberlin">YouTube</a>
          <a href="https://www.linkedin.com/company/tierheim-berlin/">LinkedIn</a>
          <a href="https://wa.me/4930768880">WhatsApp</a>
        </footer>
      </body>
      </html>
    `;

    const extraUrls = [
      'https://www.instagram.com/tierheimberlin/',
      'https://www.facebook.com/TierheimBerlin',
    ];

    const res = extractSocials(html, 'https://tierheim-berlin.de/', extraUrls);

    assert.equal(res.instagram.length, 2);
    assert.deepEqual(res.instagram[0], {
      handle: 'tierheimberlin',
      url: 'https://instagram.com/tierheimberlin',
    });
    assert.deepEqual(res.instagram[1], {
      handle: 'partner_agency',
      url: 'https://instagram.com/partner_agency',
    });

    assert.deepEqual(res.facebook, ['https://facebook.com/TierheimBerlin']);
    assert.deepEqual(res.linkedin, ['https://linkedin.com/company/tierheim-berlin']);
    // @wix boilerplate handle must be filtered out
    assert.deepEqual(res.x, ['https://x.com/tierheimberlin']);
    assert.deepEqual(res.tiktok, [{ handle: 'tierheimberlin', url: 'https://tiktok.com/@tierheimberlin' }]);
    assert.deepEqual(res.youtube, ['https://youtube.com/@tierheimberlin']);
    assert.deepEqual(res.threads, [{ handle: 'tierheimberlin', url: 'https://threads.net/@tierheimberlin' }]);
    assert.deepEqual(res.whatsapp, ['https://wa.me/4930768880']);
    assert.ok(res.all.length === 9);
  });
});
