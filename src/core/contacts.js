import { registrableHost } from './util.js';
import { decodeEntities, htmlToText, stripNonContent } from './html.js';

/**
 * @typedef {object} ExtractedEmail
 * @property {string} email Normalized lowercase email address
 * @property {'role' | 'personal' | 'freemail'} kind Mailbox classification
 * @property {boolean} sameDomain Whether the email's registrable domain matches `siteHost`
 * @property {number} score Outreach priority score (0-100, higher is better)
 */

/**
 * @typedef {object} ExtractedPhone
 * @property {string} raw Cleaned source phone string as found on the page
 * @property {string} normalized E.164 string (e.g. `"+4930123456"`) or cleaned national digits when country is unknown
 * @property {'tel' | 'text'} source Whether extracted from a `tel:` href or page text
 * @property {string | null} country ISO 3166-1 alpha-2 country code if identified (e.g. `"DE"`, `"GB"`, `"US"`), else null
 */

// ------------------------------------------------------------------ emails --

const ASSET_TLDS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'avif', 'bmp', 'tif', 'tiff',
  'css', 'js', 'mjs', 'cjs', 'map', 'json', 'xml', 'pdf', 'woff', 'woff2', 'ttf',
  'eot', 'otf', 'mp4', 'mp3', 'wav', 'webm', 'avi', 'mov', 'zip', 'gz', 'tar',
  'html', 'htm', 'php', 'asp', 'aspx', 'jsp', 'txt', 'md', 'yaml', 'yml',
]);

const JUNK_EMAIL_DOMAINS = new Set([
  'sentry.io',
  'sentry.wixpress.com',
  'wixpress.com',
  'wix.com',
  'example.com',
  'example.org',
  'example.net',
  'example.de',
  'beispiel.de',
  'muster.de',
  'mustermann.de',
  'yourdomain.com',
  'yourdomain.de',
  'domain.com',
  'domain.de',
  'domain.org',
  'domain.tld',
  'email.com',
  'email.de',
  'mysite.com',
  'yoursite.com',
  'website.com',
  'yourcompany.com',
  'company.com',
  'mydomain.com',
  'sitename.com',
  'test.com',
  'test.de',
  'demo.com',
  'localhost',
  'invalid',
  'placeholder.com',
  'squarespace.com',
  'godaddy.com',
  'wordpress.org',
  'wordpress.com',
  'schema.org',
  'w3.org',
  'gravatar.com',
  'cloudflare.com',
  'googleapis.com',
  'googleusercontent.com',
  'gstatic.com',
]);

const JUNK_LOCAL_RE =
  /^(?:test|testing|noreply|no-reply|no_reply|donotreply|do-not-reply|do_not_reply|mailer-daemon|postmaster|daemon|bounce|bounces|wordpress|wp|youremail|your-email|your\.email|yourname|your-name|firstname\.lastname|first\.last|max\.mustermann|mustermann|placeholder|someone|somebody|sample|example|demo|user|username|name|abuse|hostmaster|root|null|undefined|none|asdf|abc|xyz)$/i;

const FREEMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com',
  'gmx.de', 'gmx.net', 'gmx.at', 'gmx.ch', 'gmx.com', 'gmx.co.uk', 'gmx.org',
  'web.de', 't-online.de', 'freenet.de', 'arcor.de', 'vodafone.de', 'online.de',
  'mail.de', 'posteo.de', 'posteo.net', 'mailbox.org', 'emailn.de', '1und1.de',
  'bluewin.ch', 'hispeed.ch', 'sunrise.ch', 'aon.at', 'chello.at', 'utanet.at',
  'icloud.com', 'me.com', 'mac.com',
  'proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me', 'tutanota.com', 'tuta.io',
  'aol.com', 'aol.de', 'aol.co.uk', 'aim.com',
  'ymail.com', 'rocketmail.com', 'msn.com', 'mail.com', 'zoho.com', 'zohomail.eu',
  'fastmail.com', 'fastmail.fm', 'hushmail.com', 'inbox.com',
  'btinternet.com', 'sky.com', 'talktalk.net', 'virginmedia.com', 'blueyonder.co.uk',
  'ntlworld.com', 'orange.fr', 'wanadoo.fr', 'free.fr', 'sfr.fr', 'laposte.net',
  'libero.it', 'virgilio.it', 'alice.it', 'ziggo.nl', 'kpnmail.nl', 'xs4all.nl',
  'wp.pl', 'o2.pl', 'onet.pl', 'interia.pl',
]);

const FREEMAIL_BRAND_PREFIX_RE = /^(?:yahoo|outlook|hotmail|live|gmx|aol|yandex)\.[a-z]{2,}(?:\.[a-z]{2})?$/;

const ROLE_TOKENS = [
  'info', 'information', 'contact', 'kontakt', 'hello', 'hallo', 'hi', 'hey',
  'servus', 'moin', 'gruezi', 'bonjour', 'hola', 'ciao',
  'office', 'buero', 'buro', 'admin', 'administration', 'verwaltung', 'zentrale', 'sekretariat',
  'team', 'support', 'help', 'hilfe', 'helpdesk',
  'enquiry', 'enquiries', 'inquiry', 'inquiries', 'anfrage', 'anfragen',
  'adoption', 'vermittlung', 'tiervermittlung', 'hunde', 'hundevermittlung',
  'katzen', 'katzenvermittlung', 'kleintiere', 'tierschutz', 'tierheim', 'rescue', 'shelter',
  'fundtiere', 'fundbuero', 'notfall', 'notdienst',
  'spenden', 'spende', 'donate', 'donations', 'mitglieder', 'mitgliedschaft',
  'patenschaft', 'patenschaften', 'ehrenamt', 'volunteer', 'volunteers',
  'presse', 'press', 'pr', 'media', 'medien', 'oeffentlichkeitsarbeit', 'communications', 'comms',
  'mail', 'email', 'e-mail', 'post', 'poststelle', 'mailbox',
  'service', 'services', 'kundenservice', 'customerservice', 'customercare', 'clientcare',
  'sales', 'vertrieb', 'marketing', 'newsletter', 'shop', 'bestellung', 'order', 'orders',
  'booking', 'bookings', 'buchung', 'reservation', 'reservations', 'reservierung',
  'termin', 'termine', 'appointments', 'reception', 'empfang',
  'vorstand', 'leitung', 'geschaeftsfuehrung', 'direktion', 'praxis', 'klinik',
  'verein', 'stiftung', 'club', 'studio', 'atelier', 'agentur', 'kanzlei', 'beratung',
  'datenschutz', 'privacy', 'dpo', 'legal', 'recht', 'impressum', 'compliance',
  'billing', 'invoice', 'invoices', 'accounting', 'accounts', 'buchhaltung', 'finanzen', 'finance',
  'jobs', 'karriere', 'careers', 'bewerbung', 'hr', 'personal', 'recruitment',
  'general', 'allgemein', 'welcome', 'willkommen', 'ask', 'connect',
];

const ROLE_EXACT_SET = new Set(ROLE_TOKENS);

const PRIMARY_OUTREACH_PREFIX_RE =
  /^(?:info|kontakt|contact|hello|hallo|office|buero|vermittlung|tiervermittlung|adoption|enquir\w*|inquir\w*|team|mail|post|service|tierschutz|tierheim|anfrage)(?:[._-][a-z0-9]+)?$/;

const COMPLIANCE_ROLE_RE =
  /^(?:datenschutz|privacy|dpo|legal|recht|impressum|compliance|billing|buchhaltung|invoice|invoices|accounts?payable|accounts?receivable|abuse|security)$/;

const COMPOUND_ROLE_PREFIX_RE =
  /^(?:info|kontakt|contact|vermittlung|tiervermittlung|hunde|katzen|tierschutz|tierheim|adoption|presse|press|spenden|office|team|service|support|vorstand|booking|bookings|sales|jobs|karriere|datenschutz|mail|post)[._-][a-z0-9._-]+$/;

const EMAIL_SYNTAX_RE =
  /^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$/;

const TEXT_EMAIL_RE =
  /(?<![a-zA-Z0-9._%+-])([a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(?![a-zA-Z0-9_%+-]|\.[a-zA-Z0-9-])/g;

const OBFUSCATED_EMAIL_RE =
  /\b([a-zA-Z0-9._%+-]{1,64})\s*(?:\[|\()\s*(?:at|ät)\s*(?:\]|\))\s*([a-zA-Z0-9-]+(?:\s*(?:\.|\[(?:dot|punkt)\]|\((?:dot|punkt)\))\s*[a-zA-Z0-9-]+)+)\b/gi;

const MAILTO_HREF_RE = /href\s*=\s*(?:"([^"]*mailto:[^"]*)"|'([^']*mailto:[^']*)'|([^\s"'<>`]*mailto:[^\s"'<>`]*))/gi;
const CF_EMAIL_RE = /data-cfemail\s*=\s*(?:"([0-9a-f]{4,})"|'([0-9a-f]{4,})')/gi;

/**
 * Decode Cloudflare's XOR-obfuscated `data-cfemail` hex payload.
 * @param {string} hex
 * @returns {string}
 */
function decodeCfEmail(hex) {
  if (!hex || hex.length < 4 || hex.length % 2 !== 0) return '';
  const key = parseInt(hex.slice(0, 2), 16);
  if (!Number.isFinite(key)) return '';
  let out = '';
  for (let i = 2; i < hex.length; i += 2) {
    const code = parseInt(hex.slice(i, i + 2), 16) ^ key;
    out += String.fromCharCode(code);
  }
  return out;
}

/**
 * Check whether an email domain belongs to a consumer freemail provider.
 * @param {string} domain
 * @returns {boolean}
 */
function isFreemailDomain(domain) {
  const reg = registrableHost(domain) || domain;
  return FREEMAIL_DOMAINS.has(domain) || FREEMAIL_DOMAINS.has(reg) || FREEMAIL_BRAND_PREFIX_RE.test(reg);
}

/**
 * Check whether a local part represents a role/group mailbox rather than a named person.
 * @param {string} local
 * @returns {boolean}
 */
function isRoleLocal(local) {
  const clean = local.replace(/\+.*$/, '');
  if (ROLE_EXACT_SET.has(clean)) return true;
  if (COMPOUND_ROLE_PREFIX_RE.test(clean)) return true;
  // Numbered role mailboxes like `info1`, `office2`
  if (/^(?:info|kontakt|contact|office|team|service|mail|post)\d{1,2}$/.test(clean)) return true;
  return false;
}

/**
 * Clean, validate, and reject junk/asset/template emails.
 * @param {string} raw
 * @returns {string | null} Lowercased valid email, or null if invalid/junk.
 */
function cleanAndValidateEmail(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = decodeEntities(raw).trim();
  if (!s) return null;

  // Reject unicode escape artefacts like `u003efoo@bar.com` or `\u003e`
  if (/(?:\\?u00[0-9a-f]{2}|\\x3[ce])/i.test(s)) return null;

  if (s.includes('%')) {
    try {
      s = decodeURIComponent(s);
    } catch {
      s = s.replace(/%20/gi, ' ').replace(/%40/gi, '@');
    }
  }

  s = s
    .replace(/^mailto:/i, '')
    .split('?')[0]
    .trim()
    .replace(/^[<("'`[\s]+/, '')
    .replace(/[>)"'`.,;:!?\]\s]+$/, '')
    .toLowerCase();

  if (!s || s.length > 120 || s.includes('..')) return null;
  if (!EMAIL_SYNTAX_RE.test(s)) return null;

  const at = s.indexOf('@');
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  const tld = domain.slice(domain.lastIndexOf('.') + 1);

  if (ASSET_TLDS.has(tld)) return null;
  if (/^\d+$/.test(local)) return null;
  // Reject 24+ char hex hashes (Sentry DSNs / tracking IDs)
  if (/^[0-9a-f]{24,}$/.test(local)) return null;
  if (JUNK_LOCAL_RE.test(local)) return null;

  const reg = registrableHost(domain) || domain;
  if (JUNK_EMAIL_DOMAINS.has(domain) || JUNK_EMAIL_DOMAINS.has(reg)) return null;

  return s;
}

/**
 * Extract brand token from a hostname for lightweight affinity scoring.
 * @param {string} host
 * @returns {string}
 */
function brandToken(host) {
  const reg = registrableHost(host);
  if (!reg) return '';
  return reg.split('.')[0].replace(/[^a-z0-9]/g, '').toLowerCase();
}

/**
 * Extract, filter, classify, and score email addresses from HTML (`mailto:` links,
 * Cloudflare `data-cfemail`) and cleaned page text (including light `[at]`/`(at)` obfuscation).
 *
 * Results are deduplicated and sorted by descending `score` so the best outreach
 * email (same-domain role account) is always first.
 *
 * @param {string | null | undefined} html
 * @param {string | null | undefined} [text]
 * @param {string} [siteHost='']
 * @returns {ExtractedEmail[]}
 */
export function extractEmails(html, text, siteHost = '') {
  const siteReg = registrableHost(siteHost);
  const siteBrand = brandToken(siteHost);

  /** @type {Map<string, { email: string, fromMailto: boolean, order: number }>} */
  const found = new Map();
  let seq = 0;

  /**
   * @param {string} candidate
   * @param {boolean} fromMailto
   */
  const add = (candidate, fromMailto) => {
    const email = cleanAndValidateEmail(candidate);
    if (!email) return;
    const existing = found.get(email);
    if (existing) {
      if (fromMailto) existing.fromMailto = true;
      return;
    }
    found.set(email, { email, fromMailto, order: seq++ });
  };

  if (html && typeof html === 'string') {
    const cleanHtml = stripNonContent(html, ['script', 'style', 'template']);

    MAILTO_HREF_RE.lastIndex = 0;
    let m;
    while ((m = MAILTO_HREF_RE.exec(cleanHtml))) {
      const href = decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
      const withoutQuery = href.replace(/^mailto:/i, '').split('?')[0];
      for (const part of withoutQuery.split(/[,;]/)) {
        add(part, true);
      }
    }

    CF_EMAIL_RE.lastIndex = 0;
    while ((m = CF_EMAIL_RE.exec(cleanHtml))) {
      const decoded = decodeCfEmail(m[1] ?? m[2] ?? '');
      if (decoded) add(decoded, true);
    }
  }

  const bodyText =
    typeof text === 'string' && text.length > 0
      ? text
      : typeof html === 'string' && html.length > 0
        ? htmlToText(html)
        : '';

  if (bodyText) {
    TEXT_EMAIL_RE.lastIndex = 0;
    let m;
    while ((m = TEXT_EMAIL_RE.exec(bodyText))) {
      add(m[1], false);
    }

    OBFUSCATED_EMAIL_RE.lastIndex = 0;
    while ((m = OBFUSCATED_EMAIL_RE.exec(bodyText))) {
      const local = m[1];
      const domain = m[2]
        .replace(/\s*(?:\[|\()\s*(?:dot|punkt)\s*(?:\]|\))\s*/gi, '.')
        .replace(/\s*\.\s*/g, '.');
      add(`${local}@${domain}`, false);
    }
  }

  /** @type {Array<ExtractedEmail & { _order: number, _mailto: boolean }>} */
  const scored = [];
  for (const { email, fromMailto, order } of found.values()) {
    const [local, domain] = email.split('@');
    const emailReg = registrableHost(domain) || domain;
    const sameDomain = Boolean(siteReg && emailReg && siteReg === emailReg);

    /** @type {'role' | 'personal' | 'freemail'} */
    let kind;
    if (isFreemailDomain(domain)) {
      kind = 'freemail';
    } else if (isRoleLocal(local)) {
      kind = 'role';
    } else {
      kind = 'personal';
    }

    let score = 40;
    if (sameDomain && kind === 'role') {
      score = 90;
      if (PRIMARY_OUTREACH_PREFIX_RE.test(local)) score += 5;
      if (COMPLIANCE_ROLE_RE.test(local)) score -= 18;
    } else if (sameDomain && kind === 'personal') {
      score = 75;
    } else if (!sameDomain && kind === 'role') {
      score = 55;
      if (COMPLIANCE_ROLE_RE.test(local)) score -= 15;
      const emailBrand = brandToken(domain);
      if (siteBrand.length >= 4 && emailBrand && (emailBrand.includes(siteBrand) || siteBrand.includes(emailBrand))) {
        score += 12;
      }
    } else if (kind === 'freemail') {
      score = 50;
      const normLocal = local.replace(/[^a-z0-9]/g, '');
      if (siteBrand.length >= 4 && normLocal.includes(siteBrand)) {
        score += 12;
      }
    } else {
      score = 40;
    }

    if (fromMailto) score += 5;
    score = Math.max(0, Math.min(100, score));

    scored.push({ email, kind, sameDomain, score, _order: order, _mailto: fromMailto });
  }

  scored.sort((a, b) => b.score - a.score || Number(b._mailto) - Number(a._mailto) || a._order - b._order);

  return scored.map(({ email, kind, sameDomain, score }) => ({ email, kind, sameDomain, score }));
}

// ------------------------------------------------------------------ phones --

/** Calling code -> ISO 3166-1 alpha-2 country code (longest-prefix matched). */
const CC_TO_COUNTRY = {
  1: 'US',
  27: 'ZA',
  30: 'GR',
  31: 'NL',
  32: 'BE',
  33: 'FR',
  34: 'ES',
  36: 'HU',
  39: 'IT',
  40: 'RO',
  41: 'CH',
  43: 'AT',
  44: 'GB',
  45: 'DK',
  46: 'SE',
  47: 'NO',
  48: 'PL',
  49: 'DE',
  52: 'MX',
  55: 'BR',
  61: 'AU',
  64: 'NZ',
  65: 'SG',
  81: 'JP',
  82: 'KR',
  90: 'TR',
  91: 'IN',
  351: 'PT',
  352: 'LU',
  353: 'IE',
  354: 'IS',
  356: 'MT',
  357: 'CY',
  358: 'FI',
  359: 'BG',
  370: 'LT',
  371: 'LV',
  372: 'EE',
  385: 'HR',
  386: 'SI',
  420: 'CZ',
  421: 'SK',
  971: 'AE',
  972: 'IL',
};

const CC_KEYS_BY_LENGTH = Object.keys(CC_TO_COUNTRY).sort((a, b) => b.length - a.length);

/** ISO 3166-1 alpha-2 country code -> international calling code. */
const COUNTRY_TO_CC = {
  US: '1',
  CA: '1',
  GB: '44',
  UK: '44',
  DE: '49',
  AT: '43',
  CH: '41',
  FR: '33',
  NL: '31',
  BE: '32',
  ES: '34',
  IT: '39',
  PL: '48',
  DK: '45',
  SE: '46',
  NO: '47',
  IE: '353',
  PT: '351',
  LU: '352',
  FI: '358',
  CZ: '420',
  SK: '421',
  HU: '36',
  GR: '30',
  AU: '61',
  NZ: '64',
  JP: '81',
  KR: '82',
  SG: '65',
  IN: '91',
  ZA: '27',
  BR: '55',
  MX: '52',
  TR: '90',
  RO: '40',
  HR: '385',
  SI: '386',
  BG: '359',
};

/** Calling codes where a leading national trunk `0` is omitted in E.164 (excludes Italy +39). */
const DROP_TRUNK_ZERO_CC = new Set([
  '44', '49', '43', '41', '33', '31', '32', '353', '358', '46',
  '61', '64', '81', '82', '27', '90', '91', '359', '40', '385', '386', '421',
]);

// UK Ofcom numbering plan validation tables
const UK_02_AREAS = new Set(['20', '23', '24', '28', '29']);
const UK_SHORT_GEO_AREAS = new Set([
  '0113', '0114', '0115', '0116', '0117', '0118',
  '0121', '0131', '0141', '0151', '0161', '0191',
]);
const UK_SIX_DIGIT_AREAS = new Set([
  '013873', '015242', '015394', '015395', '015396',
  '016973', '016974', '016977',
  '017683', '017684', '017687', '019467',
]);

const PHONE_LABEL_BEFORE_RE =
  /(?:tel(?:efon|ephone)?|phone|fon|mobil|mobile|handy|hotline|call|whatsapp|fax|t|m)\s*[.:]?\s*$/i;

const NOT_PHONE_CLAUSE_RE =
  /(?:vat|v\.a\.t|ust[.-]?id(?:nr)?|steuernr|steuernummer|handelsregister|hrb|hra|\bvr\b|reg\.?[-\s]?nr|company\s*(?:reg|no\.?|number)|registered\s*(?:in|no\.?)|crn|utr|abn|iban|bic|swift|blz|kto|konto(?:nummer)?|spendenkonto|sort\s*code|account\s*(?:no\.?|number)|isbn|issn|ean|sku|art\.?[-\s]?nr|artikelnummer|bestell[-\s]?nr|kunden[-\s]?nr|mitglieds[-\s]?nr|versicherungsnr|order\s*#?)\b/i;

const IBAN_PREFIX_BEFORE_RE = /\b[A-Z]{2}\d{2}(?:[ \t]+[A-Z0-9]{4}){1,5}[ \t]*$/;
const IBAN_START_BEFORE_RE = /\b[A-Z]{2}\d{2}[ \t]*$/;

const NON_PHONE_AFTER_RE = /^\s*(?:€|\$|£|%|eur\b|usd\b|gbp\b|chf\b|px\b|em\b|rem\b|mm\b|cm\b|km\b|kg\b|m2\b|m²)/i;

const YEAR_RANGE_RE = /^\(?(?:19|20)\d{2}\s*[-–—/]\s*(?:19|20)\d{2}\)?$/;
const ISO_DATE_RE = /(?:19|20)\d{2}[-/.](?:0[1-9]|1[0-2])[-/.](?:0[1-9]|[12]\d|3[01])(?:\b|$)/;
const EU_DATE_RE = /(?:^|\D)(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:19|20)\d{2}(?:\b|$)/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

const TEL_HREF_RE = /href\s*=\s*(?:"([^"]*(?:tel|callto):[^"]*)"|'([^']*(?:tel|callto):[^']*)'|([^\s"'<>`]*(?:tel|callto):[^\s"'<>`]*))/gi;

// Phone candidate patterns (strictly horizontal whitespace so lines never bleed together,
// and `(?!\d|:)` so trailing clock times like `14:00` are never swallowed)
const INTL_PHONE_RE =
  /(?<![\dA-Za-z#])(?<!\d[./-])(?:\+|00)[ \t\u00a0]*[1-9]\d{0,2}(?:[ \t\u00a0./-]*\(0\))?(?:[ \t\u00a0./-]*\(\d{1,5}\))?(?:[ \t\u00a0./-]*\d){6,14}(?!\d|:)/g;

const NANP_PAREN_PHONE_RE =
  /(?<![\dA-Za-z#+])(?<!\d[./-])(?:1[ \t\u00a0.-]?)?\([2-9]\d{2}\)[ \t\u00a0.-]?[2-9]\d{2}[ \t\u00a0.-]?\d{4}(?!\d|:)/g;

const NANP_SEP_PHONE_RE =
  /(?<![\dA-Za-z#+])(?<!\d[./-])[2-9]\d{2}[ \t\u00a0.-][2-9]\d{2}[ \t\u00a0.-]\d{4}(?!\d|:)/g;

const NATIONAL_ZERO_PHONE_RE =
  /(?<![\dA-Za-z#+])(?<!\d[./-])(?:\(0\d{1,5}\)|0\d{1,5})(?:[ \t\u00a0]*[/-][ \t\u00a0]*\d{1,8}|[ \t\u00a0.]+\d{1,8}){1,5}(?!\d|:)/g;

const LABELED_COMPACT_PHONE_RE =
  /(?:tel(?:efon|ephone)?|phone|fon|mobil|mobile|handy|hotline|call)\s*[.:]?\s*(\+?\d{7,15})(?!\d|:)/gi;

/**
 * Validate a UK national significant number (NSN, digits after `+44` / leading `0`)
 * against Ofcom's numbering plan allocations.
 * @param {string} nsn
 * @returns {boolean}
 */
function isValidUkNsn(nsn) {
  if (!nsn || nsn.length < 9 || nsn.length > 10) return false;
  const first = nsn[0];
  if (first === '0' || first === '4' || first === '6') return false;

  if (first === '1') {
    const code4 = `0${nsn.slice(0, 3)}`;
    const code6 = `0${nsn.slice(0, 5)}`;
    const isShortGeoShape = /^1[1-9]1/.test(nsn) || /^11\d/.test(nsn);
    if (isShortGeoShape) {
      return UK_SHORT_GEO_AREAS.has(code4) && nsn.length === 10;
    }
    if (nsn.length === 9) {
      return UK_SIX_DIGIT_AREAS.has(code6);
    }
    return true;
  }

  if (first === '2') {
    return UK_02_AREAS.has(nsn.slice(0, 2)) && nsn.length === 10;
  }

  if (first === '3') {
    return /^3[0347]/.test(nsn) && nsn.length === 10;
  }

  if (first === '5') {
    return /^5[56]/.test(nsn) && nsn.length === 10;
  }

  if (first === '7') {
    return nsn.length === 10;
  }

  if (first === '8') {
    if (!/^8[047]/.test(nsn)) return false;
    if (/^800/.test(nsn)) return nsn.length === 9 || nsn.length === 10;
    return nsn.length === 10;
  }

  if (first === '9') {
    return /^9[018]/.test(nsn) && nsn.length === 10;
  }

  return false;
}

/**
 * Validate a 10-digit North American Numbering Plan (NANP) national number.
 * @param {string} d
 * @returns {boolean}
 */
function isValidNanp(d) {
  if (d.length !== 10) return false;
  if (d[0] < '2' || d[0] > '9') return false;
  if (d[3] < '2' || d[3] > '9') return false;
  if (d[1] === '1' && d[2] === '1') return false;
  if (d[4] === '1' && d[5] === '1') return false;
  return true;
}

/**
 * Detect obviously fake, placeholder, or non-phone digit sequences.
 * @param {string} raw
 * @param {string} digits
 * @returns {boolean}
 */
function isJunkPhone(raw, digits) {
  if (digits.length < 7 || digits.length > 15) return true;
  if (new Set(digits).size === 1) return true;
  if (/^0?123456789/.test(digits) || digits === '1234567890' || digits === '9876543210') return true;
  if (YEAR_RANGE_RE.test(raw)) return true;
  if (ISO_DATE_RE.test(raw)) return true;
  if (EU_DATE_RE.test(raw)) return true;
  if (IPV4_RE.test(raw)) return true;
  // Reject bare year runs like "2019 2021 2023" when not prefixed with + or 0
  if (!/^[+(0]/.test(raw)) {
    const tokens = raw.split(/[\s./-]+/).filter(Boolean);
    if (tokens.length >= 2 && tokens.every((t) => /^(?:19|20)\d{2}$/.test(t))) return true;
  }
  return false;
}

/**
 * Clean a raw phone candidate (from `tel:` href or text).
 * @param {string} raw
 * @param {'tel' | 'text'} source
 * @returns {string}
 */
function cleanRawPhone(raw, source) {
  let s = decodeEntities(String(raw || '')).trim();
  if (source === 'tel' && s.includes('%')) {
    try {
      s = decodeURIComponent(s);
    } catch {
      s = s.replace(/%20/gi, ' ').replace(/%2B/gi, '+');
    }
  }
  if (source === 'tel') {
    s = s.replace(/^(?:tel|callto):\s*/i, '').split(/[;?]/)[0];
  }
  s = s
    .replace(/\s*\([^)]*[A-Za-z][^)]*\)\s*$/, '')
    .replace(/(?:\b|\s)(?:ext|extn|extension|x)\.?\s*\d{1,6}\s*$/i, '')
    .replace(/[.,;:]+$/, '')
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

/**
 * Parse and validate a cleaned phone string into its normalized form and ISO country code.
 * @param {string} raw
 * @param {'tel' | 'text'} source
 * @param {string} defaultCountry Uppercased ISO-2 code or empty string
 * @returns {ExtractedPhone | null}
 */
function parsePhone(raw, source, defaultCountry) {
  const cleaned = cleanRawPhone(raw, source);
  if (!cleaned) return null;
  if (/[a-zA-Z]/.test(cleaned)) return null;

  const isExplicitIntl = cleaned.startsWith('+') || cleaned.startsWith('00');
  // Strip bracketed national trunk zero inside international numbers, e.g. `+49 (0) 30 ...`
  const withoutBracketZero = isExplicitIntl ? cleaned.replace(/\(\s*0\s*\)/g, '') : cleaned;
  let digits = withoutBracketZero.replace(/\D/g, '');
  if (isJunkPhone(cleaned, digits)) return null;

  // --- 1. Explicit international format (`+CC...` or `00CC...`) ---
  if (isExplicitIntl) {
    if (cleaned.startsWith('00')) {
      digits = digits.slice(2);
    }
    if (digits.length < 7 || digits.length > 15) return null;

    const cc = CC_KEYS_BY_LENGTH.find((code) => digits.startsWith(code)) || null;
    let nsn = cc ? digits.slice(cc.length) : digits;

    // Strip redundant trunk zero accidentally kept after `+44`, `+49`, etc. (not `+39`)
    if (cc && DROP_TRUNK_ZERO_CC.has(cc) && nsn.startsWith('0')) {
      nsn = nsn.replace(/^0+/, '');
      digits = cc + nsn;
    }

    if (digits.length < 7 || digits.length > 15) return null;
    if (new Set(digits).size === 1) return null;

    if (cc === '44') {
      if (!isValidUkNsn(nsn)) return null;
      return { raw: cleaned, normalized: `+44${nsn}`, source, country: 'GB' };
    }

    if (cc === '1') {
      if (!isValidNanp(nsn)) return null;
      const country = defaultCountry === 'CA' ? 'CA' : 'US';
      return { raw: cleaned, normalized: `+1${nsn}`, source, country };
    }

    if (cc === '49') {
      if (nsn.length < 5 || nsn.length > 13 || nsn.startsWith('0')) return null;
      return { raw: cleaned, normalized: `+49${nsn}`, source, country: 'DE' };
    }

    return {
      raw: cleaned,
      normalized: `+${digits}`,
      source,
      country: cc ? CC_TO_COUNTRY[cc] : null,
    };
  }

  // --- 2. National number starting with trunk `0` ---
  if (digits.startsWith('0')) {
    if (digits.startsWith('00')) return null;
    if (digits.length < 7 || digits.length > 14) return null;

    const cc = defaultCountry ? COUNTRY_TO_CC[defaultCountry] || null : null;
    const normCountry = defaultCountry === 'UK' ? 'GB' : defaultCountry || null;

    if (normCountry === 'GB') {
      const nsn = digits.slice(1);
      if (!isValidUkNsn(nsn)) return null;
      return { raw: cleaned, normalized: `+44${nsn}`, source, country: 'GB' };
    }

    if (normCountry === 'DE') {
      const nsn = digits.slice(1);
      if (nsn.length < 6 || nsn.length > 13 || nsn.startsWith('0')) return null;
      return { raw: cleaned, normalized: `+49${nsn}`, source, country: 'DE' };
    }

    if (cc && normCountry) {
      const nsn = DROP_TRUNK_ZERO_CC.has(cc) ? digits.slice(1) : digits;
      const e164Digits = cc + nsn;
      if (e164Digits.length < 7 || e164Digits.length > 15) return null;
      return { raw: cleaned, normalized: `+${e164Digits}`, source, country: normCountry };
    }

    // No defaultCountry provided: keep cleaned national digits without guessing country.
    return { raw: cleaned, normalized: digits, source, country: null };
  }

  // --- 3. North American NANP (`(415) 555-0199`, `415-555-0199`, `1-415-555-0199`) ---
  if (digits.length === 11 && digits.startsWith('1') && isValidNanp(digits.slice(1))) {
    const nsn = digits.slice(1);
    const country = defaultCountry === 'CA' ? 'CA' : 'US';
    return { raw: cleaned, normalized: `+1${nsn}`, source, country };
  }

  if (digits.length === 10 && isValidNanp(digits)) {
    const looksNanpFormatted = /^\([2-9]\d{2}\)|^[2-9]\d{2}[ .-][2-9]\d{2}[ .-]\d{4}$/.test(cleaned);
    if (looksNanpFormatted || defaultCountry === 'US' || defaultCountry === 'CA' || source === 'tel') {
      const country = defaultCountry === 'CA' ? 'CA' : 'US';
      return { raw: cleaned, normalized: `+1${digits}`, source, country };
    }
  }

  // --- 4. Country-specific non-leading-zero national formats (e.g. Denmark 8-digit, Norway 8-digit, Spain 9-digit) ---
  if (defaultCountry && COUNTRY_TO_CC[defaultCountry] && source === 'tel') {
    const cc = COUNTRY_TO_CC[defaultCountry];
    const normCountry = defaultCountry === 'UK' ? 'GB' : defaultCountry;
    if (normCountry === 'GB') {
      if (!isValidUkNsn(digits)) return null;
      return { raw: cleaned, normalized: `+44${digits}`, source, country: 'GB' };
    }
    const e164Digits = cc + digits;
    if (e164Digits.length >= 8 && e164Digits.length <= 15) {
      return { raw: cleaned, normalized: `+${e164Digits}`, source, country: normCountry };
    }
  }

  return null;
}

/**
 * Core subscriber digits (without `+` or leading national trunk `0`) used to deduplicate
 * an international form (`+4930123456`) against a national form (`030123456`).
 * @param {string} normalized
 * @returns {string}
 */
function coreDigitsOf(normalized) {
  return normalized.replace(/^\+/, '').replace(/^0+/, '');
}

/**
 * Extract, validate, normalize, and deduplicate phone numbers from HTML (`tel:` links)
 * and cleaned page text. Supports international E.164 (`+49`, `+44`, `+1`, `+43`, `+41`, etc.),
 * German/European/UK/US national formats, and accurate UK Ofcom numbering validation.
 *
 * @param {string | null | undefined} html
 * @param {string | null | undefined} [text]
 * @param {string} [defaultCountry=''] Optional ISO 3166-1 alpha-2 country code (e.g. `'DE'`, `'GB'`, `'US'`)
 * @returns {ExtractedPhone[]}
 */
export function extractPhones(html, text, defaultCountry = '') {
  const countryHint = String(defaultCountry || '').trim().toUpperCase();

  /** @type {Map<string, ExtractedPhone>} */
  const byNormalized = new Map();

  /**
   * @param {string} raw
   * @param {'tel' | 'text'} source
   */
  const record = (raw, source) => {
    const parsed = parsePhone(raw, source, countryHint);
    if (!parsed) return;
    const existing = byNormalized.get(parsed.normalized);
    if (!existing) {
      byNormalized.set(parsed.normalized, parsed);
    } else if (existing.source !== 'tel' && parsed.source === 'tel') {
      byNormalized.set(parsed.normalized, parsed);
    }
  };

  // 1. Highest trust: `tel:` hrefs in HTML
  if (html && typeof html === 'string') {
    const cleanHtml = stripNonContent(html, ['script', 'style', 'template']);
    TEL_HREF_RE.lastIndex = 0;
    let m;
    while ((m = TEL_HREF_RE.exec(cleanHtml))) {
      const href = m[1] ?? m[2] ?? m[3] ?? '';
      record(href, 'tel');
    }
  }

  // 2. Text extraction with context-based false-positive filtering
  const bodyText =
    typeof text === 'string' && text.length > 0
      ? text
      : typeof html === 'string' && html.length > 0
        ? htmlToText(html)
        : '';

  if (bodyText) {
    /**
     * Check surrounding characters to reject VAT/IBAN/HRB/currency/dimension false positives.
     * @param {number} index
     * @param {number} length
     * @returns {boolean}
     */
    const hasDisqualifyingContext = (index, length) => {
      const before = bodyText.slice(Math.max(0, index - 45), index);
      // Reject numbers inside URLs or file paths
      if (/(?:https?:\/\/|\/[a-z0-9_-]*)$/i.test(before)) return true;
      // Reject digits that are part of an IBAN even without an explicit "IBAN" label
      if (IBAN_PREFIX_BEFORE_RE.test(before)) return true;
      const matchedText = bodyText.slice(index, index + length);
      if (IBAN_START_BEFORE_RE.test(before) && /^\d{4}[ \t]+\d{4}(?:[ \t]+\d{2,4})+$/.test(matchedText)) {
        return true;
      }
      // If explicitly introduced by a phone label right before the match, allow it
      if (!PHONE_LABEL_BEFORE_RE.test(before)) {
        const clause = before.split(/[\n,;|]/).pop() || '';
        if (NOT_PHONE_CLAUSE_RE.test(clause)) return true;
      }
      const after = bodyText.slice(index + length, index + length + 12);
      if (NON_PHONE_AFTER_RE.test(after)) return true;
      return false;
    };

    /** @type {Array<[number, number]>} */
    const claimedSpans = [];
    const isClaimed = (start, end) =>
      claimedSpans.some(([s, e]) => start >= s && end <= e);

    const patterns = [INTL_PHONE_RE, NANP_PAREN_PHONE_RE, NATIONAL_ZERO_PHONE_RE, NANP_SEP_PHONE_RE];
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(bodyText))) {
        const start = m.index;
        const end = start + m[0].length;
        if (isClaimed(start, end)) continue;
        // Claim explicit international and leading-zero national spans even when rejected,
        // so later patterns cannot strip the prefix and misread the tail as another format.
        if (re === INTL_PHONE_RE || re === NATIONAL_ZERO_PHONE_RE) {
          claimedSpans.push([start, end]);
        }
        if (hasDisqualifyingContext(start, m[0].length)) continue;
        record(m[0], 'text');
      }
    }

    LABELED_COMPACT_PHONE_RE.lastIndex = 0;
    let m;
    while ((m = LABELED_COMPACT_PHONE_RE.exec(bodyText))) {
      const num = m[1];
      const numIndex = m.index + m[0].lastIndexOf(num);
      if (isClaimed(numIndex, numIndex + num.length)) continue;
      if (hasDisqualifyingContext(numIndex, num.length)) continue;
      record(num, 'text');
    }
  }

  // 3. Deduplicate shorter national/tail duplicates when a full E.164 form is present
  const entries = [...byNormalized.values()];
  const e164List = entries.filter((e) => e.normalized.startsWith('+'));

  const deduped = entries.filter((entry) => {
    const core = coreDigitsOf(entry.normalized);
    if (!entry.normalized.startsWith('+')) {
      const covered = e164List.find((intl) => {
        const intlDigits = intl.normalized.slice(1);
        return intlDigits.length > core.length && intlDigits.endsWith(core);
      });
      if (covered) {
        if (entry.source === 'tel' && covered.source !== 'tel') {
          covered.source = 'tel';
        }
        return false;
      }
    } else {
      // Drop a shorter `+...` only if it is a strict tail of a longer `+...`
      const covered = e164List.find(
        (other) => other !== entry && other.normalized.length > entry.normalized.length && other.normalized.endsWith(core)
      );
      if (covered) return false;
    }
    return true;
  });

  // Sort `tel:` sources first while keeping discovery order within each tier
  deduped.sort((a, b) => Number(b.source === 'tel') - Number(a.source === 'tel'));

  return deduped;
}
