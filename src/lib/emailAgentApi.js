// Thin client for the /api/v1/email-agent endpoints.
//
// Each yielded value is the parsed JSON object from one `data: <json>` frame.
// Frame types:
//   - { type: 'ai_message_token', content }
//       Tokens for the user-facing <message> body.
//   - { type: 'email_content_drafting', name: 'email_content' }
//       Fired when the email_content node starts generating. Mirrors
//       the chat stream's `milestone_drafting` shape.
//   - { type: 'email_design_drafting', name: 'email_design' }
//       Fired when the email_design node starts generating. May arrive
//       multiple times per turn because the design node is a ReAct loop
//       (read/edit/verify tool calls re-enter the node). Frontend
//       dedupes by `name` so the loader appears once per turn.
//   - { type: 'email_generation_started', kind: 'single' | 'sequence' }
//       Fired ONCE the moment the LLM's output reveals the kind. Lets
//       the UI show a 'Drafting…' indicator before any structured
//       webhook lands.
//   - { type: 'email_body_html_token', content, step_number? }
//       Tokens for the styled HTML body fragment (with
//       `{{CTA_<NAME>_LABEL}}`, `{{CTA_<NAME>_HREF}}`, `{{IMAGE_<NAME>}}`,
//       and any other UPPERCASE `{{TOKEN}}` placeholders intact). The
//       inbox preview text is NOT a body_html placeholder — it lives on
//       the chosen subject variant's `preview_text` and is rendered
//       separately in the UI. `step_number` is omitted (or 0) for a
//       single email; present (1-indexed) for sequence steps.
//   - { type: 'done', thread_id, email_plan, content, html }
//       The chat reply is NOT on this frame — the frontend assembles it
//       live from the `ai_message_token` stream emitted during the
//       orchestrator's pass.
//
//       Each of `email_plan`, `content`, `html` is ONLY populated when
//       that artifact was actually produced THIS turn. A null means the
//       corresponding node didn't run — the frontend should PRESERVE its
//       prior local snapshot (so a content-only revision leaves the
//       design tab's HTML intact, and a pure conversational turn doesn't
//       clobber anything).
//
//       `email_plan` — full EmailPlan dict from the CMO, or null.
//       `content`   — { kind: 'single'|'sequence', single, sequence } | null
//                     `single` is a copy-only SingleEmail dict (subject_lines,
//                     body, ctas, ab_tests, placeholders — NO email_html).
//                     `sequence` is a list of copy-only EmailStep dicts.
//       `html`      — { kind: 'single'|'sequence', single, sequence } | null
//                     `single` is the raw HTML string (or null on sequence
//                     kind). `sequence` is a list of {step_number, email_html}
//                     entries (or null on single kind).
//
//       `images`    — { homepage: [], attachment: [{image_url, title,
//                     description}] } — the images THIS turn attached,
//                     as the agent described them. Earlier turns' are not repeated.
//       `files`     — [{attachment_id, attachment_url, title, description}] — the non-image files THIS turn attached.
//
//       Images are embedded in `email_html` by their URL; nothing to substitute.
//   - { type: 'error', status, code, message }
//       Structured error frame (Timeout Error / GrowvanaException class /
//       Unknown Error). Includes the blueprint-missing message when the
//       backend can't find a blueprint for this thread.
//
// Structured email blocks (metadata, subject_lines, body, ctas, cta_ab_tests,
// subject_line_ab_test, segmentation_strategy, warnings, sequence_metadata,
// step_metadata) do NOT come over this stream — they arrive via the
// webhook relay. Subscribe with `subscribeProgress(thread_id)`.

import { apiKeyHeader, jsonHeaders } from './apiKey';
import { dummyAccountIdFor } from './growvanaAccount';
import { appendMemorySelection } from './memoryApi';

const API_BASE = import.meta.env.VITE_API_BASE_URL;

/**
 * POST /api/v1/email-agent/init
 * Returns { thread_id, ai_message, questions: [{gap, question, options}] }.
 * Mirrors the foundation phase's /chat/init — kicks off email-side gap
 * analysis, returns 3–7 questions for the user to answer inline.
 *
 * `thread_id` is the email-side identifier the agent persists under.
 * `foundation_thread_id` is the (possibly different) phase-1 thread whose
 * checkpoint we pull brand_bible + buyer_personas from. Pass the SAME value
 * when foundation and email share a thread; pass a different one when they
 * were created independently.
 */
export async function initEmailAgent({ thread_id, foundation_thread_id, memory_selection }) {
  const res = await fetch(`${API_BASE}/email-agent/init`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({
      thread_id,
      foundation_thread_id,
      growvana_account_id: dummyAccountIdFor(foundation_thread_id || thread_id),
      memory_selection,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`email-agent init failed (${res.status}): ${text || res.statusText}`);
  }
  return res.json();
}

/**
 * POST /api/v1/email-agent/init_with_pdf  (multipart/form-data)
 * Returns the same shape as /init — { thread_id, ai_message, questions }.
 * Skips the phase-1 checkpoint entirely; brand_bible + buyer_personas are
 * sourced from the uploaded PDF (must contain the headings "Brand Bible"
 * and "Buyer Personas" in that order).
 */
export async function initEmailAgentWithPdf({ thread_id, pdfFile, memory_selection }) {
  const form = new FormData();
  form.append('thread_id', thread_id);
  form.append('growvana_account_id', dummyAccountIdFor(thread_id));
  appendMemorySelection(form, memory_selection);
  form.append('pdf_file', pdfFile);
  const res = await fetch(`${API_BASE}/email-agent/init_with_pdf`, {
    method: 'POST',
    // Key only — the browser sets Content-Type itself here, boundary included.
    headers: apiKeyHeader(),
    body: form,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`email-agent init_with_pdf failed (${res.status}): ${text || res.statusText}`);
  }
  return res.json();
}

export async function* streamEmailAgent({
  thread_id,
  user_message,
  gap_answers,
  attachment_urls,
  webhook_request,
  signal,
}) {
  const body = { email_request: { thread_id } };
  if (user_message !== undefined) body.email_request.user_message = user_message;
  if (gap_answers !== undefined) body.email_request.gap_answers = gap_answers;
  // `attachment_urls` — images and files sent THIS turn. An image joins the
  // campaign's images and can go in the email (by this URL); any other file is
  // context. The agent describes each on arrival; `done` returns those descriptions.
  if (attachment_urls && attachment_urls.length > 0) {
    body.email_request.attachment_urls = attachment_urls;
  }
  if (webhook_request) body.webhook_request = webhook_request;

  const res = await fetch(`${API_BASE}/email-agent/stream`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`email-agent stream failed (${res.status}): ${text || res.statusText}`);
  }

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

