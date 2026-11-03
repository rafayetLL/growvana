// Thin client for the ASIN Health Checker — our TEST screen for it. The real frontend
// is built elsewhere and only calls `/daily` and `/weekly`.
//
// The daily and weekly have no thread and no stream: every call is one request and one
// JSON answer, and the backend stores nothing. The chat (below) has both.
//
//   POST /api/v1/asin-health/daily    { account_ids? }   (every company when left out)
//     → { date, accounts: [{ account_id, alerts, content, errors? }] }
//       alerts   [{ asin, rules: [{ rule_id (A1..A10), name (the spec's), severity (high | medium) }],
//                  alert_message, tags: [{ label, value, bad }], check_first }]
//                one per ASIN with an alert, its rules most severe first and one
//                message covering them all; the most severe ASIN first. Tags are the
//                model's notable figures from all the ASIN's data (empty, and
//                check_first null, when its call failed)
//       content  [{ asin, cdq: { score (null when a check is unscored),
//                  dimensions: [{ dimension, weight, points,
//                  sub_attributes: [{ sub_attribute, weight, points }] }] } }]
//                every ASIN, lowest first
//       errors   only when a model call failed for that company
//
//   POST /api/v1/asin-health/weekly   { account_ids? }   like the daily
//     The raw data's last 14 days (this week against last) and our stored dailies of the
//     week (the data API's /dailies). Per ASIN only, like the daily.
//     → { date, accounts: [{ account_id, asins: [{ asin, daily_check_trend, reasons,
//         summary }], errors? }] }
//       asins: every ASIN the daily alerted on this week or over a weekly threshold, the
//       most severe first; quiet ones are left out. reasons are code's — one line per
//       daily alert ("A2 Buy box lost: daily alert on 3 of 7 days"), then each threshold;
//       daily_check_trend (improving | worsening | steady, over the ASIN's whole week) and
//       summary the model's (null when its call failed). `severity` and `days` went on
//       2026-10-30.
//     Until 2026-10-30: { account_id, act_on: [{ asin, reasons, note }] }.
//
//   Until 2026-10-30 the weekly was sent our 7 daily answers instead
//   (`{ daily_results: [...] }`) and answered `{ account_id, message, asins: [{ asin,
//   direction, note }] }`; commented below and in the backend.
//
// The chat — the one part with a thread, one company per thread:
//
//   POST /api/v1/asin-health/chat/init     { thread_id, account_id } → { thread_id, account_id }
//   POST /api/v1/asin-health/chat/stream   { thread_id, user_message } → SSE frames:
//   (under /asin-health-chat/* until 2026-11-03)
//     { type: 'ai_message_token', content }   many, in order
//     { type: 'done', thread_id, ai_message } | { type: 'error', message }
//   Until 2026-10-30 it also sent { type: 'data_query', query } per data read (commented).
//
// The test screen's own data: the raw data, from the DUMMY data API
// (`POST /api/v1/asin-health-data`) — what the data team will serve; it names the
// companies and ASINs and fills the ASIN data tab. The 7 mock daily answers it sent to
// the weekly (`src/data/asinHealthMockDailies.json`) are no longer read.

import { jsonHeaders } from './apiKey.js';

// Already ends in `/api/v1`, like every other client's base.
const API_BASE = import.meta.env.VITE_API_BASE_URL;

async function throwFromResponse(res, label) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON body — fall through to statusText */
  }
  const message =
    body?.message ||
    (Array.isArray(body?.detail)
      ? body.detail.map((d) => d.msg || JSON.stringify(d)).join('; ')
      : body?.detail) ||
    res.statusText ||
    'request failed';
  const err = new Error(`${label}: ${message}`);
  err.status = body?.error || null;
  err.httpStatus = res.status;
  throw err;
}

async function postJson(path, body, label, signal) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify(body || {}),
    signal,
  });
  if (!res.ok) await throwFromResponse(res, label);
  return res.json();
}

/** Every company's raw data from the dummy data API: { date, accounts: [{ account,
 *  snapshots, listings }] }. */
export function getAsinHealthData(signal) {
  const today = new Date().toISOString().slice(0, 10);
  return postJson('/asin-health-data', { account_ids: [], date: today }, 'Could not load the data', signal);
}

/** `run` is 'daily' | 'weekly'; `accountIds` the companies to run, every one when empty.
 *  Takes a minute or more. (Until 2026-10-30 it always ran every company.) */
export async function runAsinHealth(run, accountIds, signal) {
  const body = accountIds?.length ? { account_ids: accountIds } : {};
  if (run === 'weekly') return postJson('/asin-health/weekly', body, 'The weekly failed', signal);
  return postJson('/asin-health/daily', body, 'The daily check failed', signal);
}

// ── Sending a content issue to the PDP agent (2026-11-02) ─────────────────────────
//
// The PDP agent audits an Amazon listing from its page link (`platform: "amazon"`,
// `path: "page_scrape"`) and needs the company's Foundation thread for its brand
// context. The real frontend will send its project's own Foundation id; this test screen
// uses a DUMMY per company, all three on real Amazon listings (2026-11-02): Naturade's most
// used Foundation (its three newer ones have no Brand Bible, so PDP refuses them), and one
// each for CRC Industries and DuPont, built from their websites on 2026-11-02 (gap
// questions skipped). Beachwaver's was 201108d2-dfa2-4e7f-a22f-5a4ce80783cc (archived).
export const PDP_FOUNDATION_IDS = {
  naturade: '3dafddae-ecd1-4a37-9127-4941de17d60d',
  crc_industries: 'b99f5bd2-59ca-477f-8edf-2a404a10d8c4',
  dupont: 'ce49433d-1ef1-40c6-b739-625f2b6d8b7a',
};

// Every Amazon marketplace SP-API serves, by its country code and its marketplace ID
// (developer-docs.amazon/sp-api/docs/marketplace-ids, 2026-11-02), → its site. The site
// MATTERS: an ASIN lives per marketplace, and the same one can be missing or a different
// listing on another site (tested 2026-11-02: a UK listing 404s on amazon.com; the Braid
// Balm 404s on amazon.ca and amazon.com.br). Each site answered on 2026-11-02. SP-API's
// own `domainName` (Sellers API) is the same value, so an account that carries a domain is
// used as it is. `GB` is UK's ISO code, which the Sellers API returns.
const AMAZON_MARKETPLACES = [
  ['CA', 'A2EUQ1WTGCTBG2', 'www.amazon.ca'],
  ['US', 'ATVPDKIKX0DER', 'www.amazon.com'],
  ['MX', 'A1AM78C64UM0Y8', 'www.amazon.com.mx'],
  ['BR', 'A2Q3Y263D00KWC', 'www.amazon.com.br'],
  ['IE', 'A28R8C7NBKEWEA', 'www.amazon.ie'],
  ['ES', 'A1RKKUPIHCS9HS', 'www.amazon.es'],
  ['UK', 'A1F83G8C2ARO7P', 'www.amazon.co.uk'],
  ['GB', 'A1F83G8C2ARO7P', 'www.amazon.co.uk'],
  ['FR', 'A13V1IB3VIYZZH', 'www.amazon.fr'],
  ['BE', 'AMEN7PMS3EDWL', 'www.amazon.com.be'],
  ['NL', 'A1805IZSGTT6HS', 'www.amazon.nl'],
  ['DE', 'A1PA6795UKMFR9', 'www.amazon.de'],
  ['IT', 'APJ6JRA9NG5V4', 'www.amazon.it'],
  ['SE', 'A2NODRKZP88ZB9', 'www.amazon.se'],
  ['ZA', 'AE08WJ6YKNBMC', 'www.amazon.co.za'],
  ['PL', 'A1C3SOZRARQ6R3', 'www.amazon.pl'],
  ['EG', 'ARBP9OOSHTCHU', 'www.amazon.eg'],
  ['TR', 'A33AVAJ2PDY3EV', 'www.amazon.com.tr'],
  ['SA', 'A17E79C6D8DWNP', 'www.amazon.sa'],
  ['AE', 'A2VIGQ35RCS4UG', 'www.amazon.ae'],
  ['IN', 'A21TJRUUN4KGV', 'www.amazon.in'],
  ['SG', 'A19VAU5U5O7RUS', 'www.amazon.sg'],
  ['AU', 'A39IBJ37TRP1C6', 'www.amazon.com.au'],
  ['JP', 'A1VC38T7YXB528', 'www.amazon.co.jp'],
];
const AMAZON_HOSTS = {};
for (const [code, id, host] of AMAZON_MARKETPLACES) {
  AMAZON_HOSTS[code] = host;
  AMAZON_HOSTS[id] = host;
}
// Only these sites are ever linked to; a domain outside the list is refused, not trusted.
const KNOWN_SITES = new Set(AMAZON_MARKETPLACES.map(([, , host]) => host));
// Until 2026-11-02 only four were known:
// const AMAZON_HOSTS = { US: 'www.amazon.com', UK: 'www.amazon.co.uk', CA: 'www.amazon.ca', DE: 'www.amazon.de' };

/** The product's own page on its marketplace's site: `https://www.amazon.co.uk/dp/<ASIN>`.
 *  `marketplace` may be a country code (`US`, `UK` / `GB`), an SP-API marketplace ID
 *  (`ATVPDKIKX0DER`) or the site itself (`www.amazon.de`, `amazon.de`). Null when it is
 *  none of these, so no link is guessed. */
export function amazonProductUrl(asin, marketplace) {
  const value = String(marketplace || '').trim();
  if (!asin || !value) return null;
  const site = value.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const host = site.startsWith('www.') ? site : `www.${site}`;
  if (KNOWN_SITES.has(host)) return `https://${host}/dp/${asin}`;
  const known = AMAZON_HOSTS[value.toUpperCase()];
  return known ? `https://${known}/dp/${asin}` : null;
}

// A listing whose page Amazon shows. Search-suppressed listings are hidden from search
// only, so their page still opens; suppressed and inactive ones may have no page.
const LISTING_HAS_PAGE = new Set(['active', 'search-suppressed']);

/** True when a listing can go to the PDP agent: a CDQ score under 70, not a parent (a
 *  parent has no page of its own), and a listing status whose page Amazon shows. */
export function canSendToPdp({ score, role, listingStatus }) {
  if (score === null || score === undefined || score >= 70) return false;
  if (role === 'parent') return false;
  return LISTING_HAS_PAGE.has(listingStatus);
}

/** Open a chat thread on one company. */
export function initAsinChat(threadId, accountId, signal) {
  return postJson(
    '/asin-health/chat/init',
    { thread_id: threadId, account_id: accountId },
    'Could not start the chat',
    signal,
  );
}

/** One question; yields the stream's frames as they arrive. */
export async function* streamAsinChat(threadId, userMessage, signal) {
  const res = await fetch(`${API_BASE}/asin-health/chat/stream`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ thread_id: threadId, user_message: userMessage }),
    signal,
  });
  if (!res.ok || !res.body) await throwFromResponse(res, 'The chat failed');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n\n');
    buf = parts.pop() ?? '';
    for (const p of parts) {
      const line = p.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trimStart();
      if (!payload) continue;
      try {
        yield JSON.parse(payload);
      } catch {
        /* ignore malformed chunk */
      }
    }
  }
}

// The weekly on our 7 daily answers (until 2026-10-30): the screen sent its mock dailies.
// let mockDailies = null;
//
// /** The 7 mock daily answers, loaded once and kept out of the main bundle. */
// export function loadMockDailies() {
//   mockDailies ||= import('../data/asinHealthMockDailies.json').then((m) => m.default);
//   return mockDailies;
// }
//
// export async function runAsinHealth(run, signal) {
//   if (run === 'weekly') {
//     const dailies = await loadMockDailies();
//     return postJson('/asin-health/weekly', { daily_results: dailies }, 'The weekly review failed', signal);
//   }
//   return postJson('/asin-health/daily', {}, 'The daily check failed', signal);
// }

// Until 2026-10-29 the screen also listed the companies and loaded a free preview from
// the backend; both routes are commented out there.
// export async function getAsinHealthAccounts(signal) {
//   const res = await fetch(`${API_BASE}/asin-health/accounts`, { headers: apiKeyHeader(), signal });
//   if (!res.ok) await throwFromResponse(res, 'Could not load companies');
//   return res.json();
// }
//
// export function previewAsinHealth(run, accountIds, signal) {
//   return postJson(`/asin-health/${run}/preview`, { account_ids: accountIds }, `Could not load the ${run} data`, signal);
// }
