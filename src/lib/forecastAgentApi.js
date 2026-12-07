// Thin client for the /api/v1/forecasting-agent endpoints (backend `dev`).
//
// Both POST bodies are wrapped — { init_request: {...} } and { stream_request: {...} }.
//   POST /init                     { thread_id, account_name?, foundation_thread_id?,
//                                    file_urls?, growvana_account_id, memory_selection? }
//                                  → { thread_id, account_name, ai_message, files }
//                                  400 ThreadExistsError when the id is taken.
//   POST /stream (SSE)             { thread_id, user_message?, gap_answers?, attachment_urls? }
//   POST /upload/{thread_id}       multipart `files` → [file] — staged for the next turn
//   GET  /threads                  → [{ thread_id, account_name, status, turn_count, updated_at, title }]
//   GET  /threads/{thread_id}      → { status, total_cost_usd, pending_questions, pending_brief,
//                                      uploads, outputs, turns: [{ user_message, files_added,
//                                      gap_answers, frames, status, error }], last_turn }
//   GET  /threads/{thread_id}/live (SSE) — re-attach to a running turn (replays, then live);
//                                  409 when no turn runs here
//   POST /threads/{thread_id}/interrupt → { interrupted }
//   DELETE /threads/{thread_id}    → { deleted } — refused while a turn runs
//   GET  /files/{thread_id}/{name} — a deliverable's bytes
//
// Stream frames (`type`): ai_message_token {content, segment} · tool_activity
// {tool, label, summary, status} · questions {questions, understanding, assumptions,
// missing} · file {name, mime_type, size_bytes, description} · file_problem {name,
// problem, remedy} · then one done {ai_message, files, file_problems, questions,
// understanding, assumptions, missing, usage} or error {status, code, message}.
// Closing the stream does NOT stop a turn — only /interrupt does.
//
// These routes are not behind the API key on the backend; the key is sent anyway
// so nothing breaks the day they are.

import { apiKeyHeader, jsonHeaders } from './apiKey';
import { dummyAccountIdFor } from './growvanaAccount';

const API_BASE = import.meta.env.VITE_API_BASE_URL;
const BASE = `${API_BASE}/forecasting-agent`;

export const FORECAST_THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// A non-OK response as an Error carrying the backend's message. `status` is the
// exception class (`ThreadExistsError`), `code` its details code.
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
  err.code = body?.details?.code || null;
  err.httpStatus = res.status;
  throw err;
}

async function getJson(url, label) {
  const res = await fetch(url, { headers: apiKeyHeader() });
  if (!res.ok) await throwFromResponse(res, label);
  return res.json();
}

export async function initForecastThread({
  thread_id,
  account_name,
  foundation_thread_id,
  memory_selection,
}) {
  const body = {
    thread_id,
    growvana_account_id: dummyAccountIdFor(foundation_thread_id || thread_id),
  };
  if (account_name) body.account_name = account_name;
  if (foundation_thread_id) body.foundation_thread_id = foundation_thread_id;
  if (memory_selection !== undefined) body.memory_selection = memory_selection;
  // Wrapped: the endpoint also takes an optional `webhook_request`, so FastAPI
  // expects each body parameter under its own key.
  const res = await fetch(`${BASE}/init`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ init_request: body }),
  });
  if (!res.ok) await throwFromResponse(res, 'Could not open the forecast thread');
  return res.json();
}

export function listForecastThreads() {
  return getJson(`${BASE}/threads?limit=100`, 'Could not list forecast threads');
}

export function getForecastThread(thread_id) {
  return getJson(
    `${BASE}/threads/${encodeURIComponent(thread_id)}`,
    'Could not load the forecast thread',
  );
}

export async function uploadForecastFiles(thread_id, files) {
  const form = new FormData();
  for (const file of files) form.append('files', file, file.name);
  const res = await fetch(`${BASE}/upload/${encodeURIComponent(thread_id)}`, {
    method: 'POST',
    headers: apiKeyHeader(), // the browser sets the multipart Content-Type
    body: form,
  });
  if (!res.ok) await throwFromResponse(res, 'Upload failed');
  return res.json();
}

export async function interruptForecastTurn(thread_id) {
  const res = await fetch(`${BASE}/threads/${encodeURIComponent(thread_id)}/interrupt`, {
    method: 'POST',
    headers: apiKeyHeader(),
  });
  if (!res.ok) await throwFromResponse(res, 'Could not stop the turn');
  return res.json();
}

export async function deleteForecastThread(thread_id) {
  const res = await fetch(`${BASE}/threads/${encodeURIComponent(thread_id)}`, {
    method: 'DELETE',
    headers: apiKeyHeader(),
  });
  if (!res.ok) await throwFromResponse(res, 'Could not delete the thread');
  return res.json();
}

// Built from API_BASE rather than taken from the payload's `url`, which the
// backend builds from its own PUBLIC_BASE_URL and may point elsewhere.
export function forecastOutputUrl(thread_id, file_name) {
  return `${BASE}/files/${encodeURIComponent(thread_id)}/${encodeURIComponent(file_name)}`;
}

async function* readFrames(res) {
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
      if (!line.startsWith('data:')) continue; // `: ping` heartbeats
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

export async function* streamForecastTurn({
  thread_id,
  user_message,
  gap_answers,
  attachment_urls,
  signal,
}) {
  const body = { thread_id };
  if (user_message) body.user_message = user_message;
  if (gap_answers) body.gap_answers = gap_answers;
  if (attachment_urls?.length) body.attachment_urls = attachment_urls;
  const res = await fetch(`${BASE}/stream`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ stream_request: body }), // wrapped, like /init
    signal,
  });
  if (!res.ok || !res.body) await throwFromResponse(res, 'Forecast turn failed');
  yield* readFrames(res);
}

export async function* streamForecastLive({ thread_id, signal }) {
  const res = await fetch(`${BASE}/threads/${encodeURIComponent(thread_id)}/live`, {
    headers: apiKeyHeader(),
    signal,
  });
  if (!res.ok || !res.body) await throwFromResponse(res, 'Could not re-attach to the turn');
  yield* readFrames(res);
}
