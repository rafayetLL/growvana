import React, { useEffect, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import Sidebar from './Sidebar.jsx';
import MemoryPicker from './MemoryPicker.jsx';
import { IconArrowLeft, IconArrowRight, IconChart, IconDownload } from './icons.jsx';
import {
  initForecastThread,
  listForecastThreads,
  getForecastThread,
  deleteForecastThread,
  uploadForecastFiles,
  interruptForecastTurn,
  streamForecastTurn,
  streamForecastLive,
  forecastOutputUrl,
} from '../lib/forecastAgentApi.js';
import { apiKeyHeader } from '../lib/apiKey.js';
import './ForecastAgentScreen.css';

// Forecasting Agent screen — a React port of the backend's original page
// (growvana-ai-backend UI/index.html, served at /agent), with its look, its
// thread list, starters, question cards, usage rows and composer. What it adds:
// the account name and memory picker on the welcome screen (issue #346), read
// when the first message creates the thread, and the preview panel on the right
// for the workbooks the agent delivers. Wire in lib/forecastAgentApi.js.
//
// A turn is an ordered list of blocks — prose, an activity card (consecutive
// tool calls), a file, an error — built by `applyFrame`, which renders a live
// stream and a reopened thread's stored frames the same way. The question card
// always sits last in its turn.

const PANEL_OPEN_KEY = 'growvana.forecast.artifactPanelOpen';
const SUPPORTED_FILE = /\.(xlsx|xlsm|xls|csv|tsv|pdf|pptx|docx|txt|md|json|png|jpe?g|webp)$/i;
const FILE_ACCEPT = '.xlsx,.xlsm,.xls,.csv,.tsv,.pdf,.pptx,.docx,.txt,.md,.json,.png,.jpg,.jpeg,.webp';
// What the original sends when a turn carries files and no words.
const FILES_ONLY_MESSAGE = 'I have attached files for context.';

const STARTERS = [
  ['Build a Q4 forecast', 'Weekly units ordered and shipped COGS by ASIN through December 31.'],
  ['How did last week go?', 'Compare the latest complete week to the prior one, and flag what to worry about.'],
  ['Plan purchase orders', 'What should I order each week to hold 6–8 weeks of cover through year end?'],
  ['Path to a target', 'What growth is required to close the year at a number I give you?'],
];

let keySeq = 0;
function newKey() {
  keySeq += 1;
  return `k${keySeq}`;
}

function newThreadId() {
  return 'fc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}

function fmtBytes(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function fmtDuration(s) {
  return s >= 60 ? `${(s / 60).toFixed(1)}m` : `${Math.round(s)}s`;
}

function readPanelOpen() {
  try {
    const stored = window.localStorage.getItem(PANEL_OPEN_KEY);
    return stored === null ? true : stored === '1';
  } catch {
    return true;
  }
}

function writePanelOpen(open) {
  try {
    window.localStorage.setItem(PANEL_OPEN_KEY, open ? '1' : '0');
  } catch {
    /* storage unavailable — the state still lives in React */
  }
}

// ---- Turns ------------------------------------------------------------------

function newTurn(live) {
  return { key: newKey(), kind: 'turn', blocks: [], qs: null, qsState: null, qsAnswers: null, usage: null, live };
}

function errorItem(status, code, message) {
  return { key: newKey(), kind: 'error', status, code, message };
}

function briefOf(frame) {
  return {
    understanding: frame.understanding || [],
    assumptions: frame.assumptions || [],
    missing: frame.missing || [],
  };
}

// One frame → the turn. Text frames carry a `segment` that increments at every
// new text block; a new segment, or any other block in between, starts a new
// prose block. Consecutive tool calls share one activity card.
function applyFrame(turn, frame) {
  const blocks = turn.blocks;
  const last = blocks[blocks.length - 1];
  switch (frame.type) {
    case 'ai_message_token': {
      const seg = frame.segment ?? null;
      if (last && last.type === 'prose' && last.seg !== 'done' && (last.seg === null || seg === null || last.seg === seg)) {
        const merged = { ...last, raw: last.raw + (frame.content || ''), seg: seg ?? last.seg };
        return { ...turn, blocks: [...blocks.slice(0, -1), merged] };
      }
      return { ...turn, blocks: [...blocks, { type: 'prose', seg, raw: frame.content || '' }] };
    }
    case 'tool_activity': {
      const item = {
        tool: frame.tool || 'tool',
        label: frame.label || 'Working',
        summary: frame.summary || '',
        denied: frame.status === 'denied',
      };
      if (last && last.type === 'acts') {
        return { ...turn, blocks: [...blocks.slice(0, -1), { ...last, items: [...last.items, item] }] };
      }
      const kept = last && last.type === 'prose' && !last.raw ? blocks.slice(0, -1) : blocks;
      return { ...turn, blocks: [...kept, { type: 'acts', items: [item] }] };
    }
    case 'file':
      return { ...turn, blocks: [...blocks, { type: 'file', file: frame }] };
    case 'questions':
      return { ...turn, qs: { questions: frame.questions || [], brief: briefOf(frame) }, qsState: 'open' };
    case 'done': {
      // `ai_message` is every text block of the turn joined by a blank line, plus
      // anything the runtime appended (the "say continue" note after a time limit,
      // the sentence after a crash). The streamed blocks are a prefix of it: show
      // the remainder, and the whole message only when nothing streamed.
      const msg = (frame.ai_message || '').trim();
      const streamed = blocks.filter((b) => b.type === 'prose').map((b) => b.raw.trim()).filter(Boolean);
      const joined = streamed.join('\n\n');
      let extra = '';
      if (!streamed.length) extra = msg;
      else if (joined && msg.startsWith(joined)) extra = msg.slice(joined.length).trim();
      else if (msg && msg !== joined) extra = msg;
      const next = extra ? [...blocks, { type: 'prose', seg: 'done', raw: extra }] : blocks;
      return { ...turn, blocks: next, usage: frame.usage || {} };
    }
    case 'error':
      return {
        ...turn,
        blocks: [...blocks, { type: 'error', status: frame.status, code: frame.code, message: frame.message }],
      };
    default:
      return turn;
  }
}

// Stored `gap_answers` carry only the questions the user answered, so they are
// paired by `question_id`, never by position.
function answersFor(questions, rows) {
  const by = new Map((rows || []).filter((r) => r && r.answer).map((r) => [r.question_id, r.answer]));
  return (questions || []).map((q, i) => {
    const a = by.get(q.id) || by.get(`q${i + 1}`);
    return a ? [a] : [];
  });
}

function answersItem(questions, answers) {
  return { key: newKey(), kind: 'answers', questions, answers };
}

function userItem(text, files) {
  return { key: newKey(), kind: 'user', text, files };
}

// GET /threads/{id} → the feed. Each stored turn carries the frames it emitted,
// so history renders through `applyFrame` exactly as the live stream did. The
// open brief (if any) is the last turn's; a turn still running is left to /live.
function replayThread(d) {
  const items = [
    {
      key: newKey(),
      kind: 'meta',
      status: d.status,
      turns: d.turn_count,
      spent: d.total_cost_usd || 0,
      filesIn: (d.uploads || []).length,
      filesOut: (d.outputs || []).length,
    },
  ];
  const turns = d.turns || [];
  // Uploads no turn names (older threads) go on the first user turn so their names survive a reload.
  const claimed = new Set();
  turns.forEach((tr) => (tr.files_added || []).forEach((f) => claimed.add(f.relpath || f.name)));
  const unclaimed = (d.uploads || []).filter((f) => !claimed.has(f.relpath || f.name));
  const pendingOpen = (d.pending_questions || []).length > 0 || Boolean(d.pending_brief);
  let prevQuestions = null;
  let openTurn = null;
  let running = false;
  turns.forEach((tr, i) => {
    const last = i === turns.length - 1;
    if (tr.gap_answers?.length && prevQuestions) {
      items.push(answersItem(prevQuestions, answersFor(prevQuestions, tr.gap_answers)));
    }
    const files = [...(tr.files_added || []), ...(i === 0 ? unclaimed : [])].map((f) => ({ name: f.name, size: f.size_bytes }));
    if (tr.user_message || files.length) items.push(userItem(tr.user_message || '', files));
    if (tr.status === 'running' && last) {
      running = true;
      return;
    }
    let turn = newTurn(false);
    const next = turns[i + 1];
    for (const f of tr.frames || []) {
      if (f.type === 'questions') {
        const questions = f.questions || [];
        turn = applyFrame(turn, f);
        if (last && pendingOpen) {
          openTurn = turn.key;
        } else {
          turn = { ...turn, qsState: 'settled', qsAnswers: answersFor(questions, next?.gap_answers) };
        }
        prevQuestions = questions;
        continue;
      }
      if (f.type === 'done' && f.questions?.length) prevQuestions = f.questions;
      turn = applyFrame(turn, f);
    }
    if (tr.status === 'error' && tr.error && !turn.blocks.some((b) => b.type === 'error')) {
      turn = { ...turn, blocks: [...turn.blocks, { type: 'error', status: 'Turn failed', code: 'turn_error', message: tr.error }] };
    }
    items.push(turn);
  });
  // A thread from before turns were stored: the last reply and the open brief are all there is.
  if (!turns.length && d.last_turn) {
    let turn = applyFrame(newTurn(false), d.last_turn);
    if ((d.pending_questions || []).length || d.pending_brief) {
      turn = { ...turn, qs: { questions: d.pending_questions || [], brief: d.pending_brief || {} }, qsState: 'open' };
      openTurn = turn.key;
    }
    items.push(turn);
  }
  return { items, openTurn, running };
}

// The open question card's picks, preset to each recommended option. `explicit`
// marks what the user actually touched — a typed reply sends only those.
function openCard(turnKey, questions) {
  const picks = {};
  questions.forEach((q) => {
    if (q.recommended && (q.options || []).includes(q.recommended)) picks[q.id] = q.recommended;
  });
  return { turnKey, questions, picks, explicit: {}, otherShown: {}, otherText: {} };
}

function cardAnswers(card, onlyTouched) {
  return card.questions.map((q) => {
    if (onlyTouched && !card.explicit[q.id]) return [];
    return card.picks[q.id] ? [card.picks[q.id]] : [];
  });
}

function updateTurn(feed, key, transform) {
  return feed.map((item) => (item.key === key ? transform(item) : item));
}

function titleFrom(text) {
  return text.slice(0, 52);
}

// ---- Preview helpers (the panel on the right) -------------------------------

function fileExtension(fileName) {
  const idx = (fileName || '').lastIndexOf('.');
  return idx === -1 ? '' : fileName.slice(idx + 1).toLowerCase();
}

// How a file is rendered is decided from `mime_type` — the extension is a
// fallback used ONLY when the backend could not name one.
const SPREADSHEET_MIME_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // xlsx
  'application/vnd.ms-excel.sheet.macroEnabled.12', // xlsm
  'text/csv',
]);
const SPREADSHEET_EXTENSIONS = new Set(['xlsx', 'xlsm', 'csv']);
const TEXT_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'json']);

function previewKind(fileName, mimeType) {
  if (mimeType && mimeType !== 'application/octet-stream') {
    if (SPREADSHEET_MIME_TYPES.has(mimeType)) return 'sheet';
    if (mimeType === 'application/pdf') return 'pdf';
    if (mimeType.startsWith('text/') || mimeType === 'application/json') return 'text';
    return 'other';
  }
  const ext = fileExtension(fileName);
  if (SPREADSHEET_EXTENSIONS.has(ext)) return 'sheet';
  if (ext === 'pdf') return 'pdf';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  return 'other';
}

// SheetJS reads a sheet's range off its own `!ref`, so capping rows means
// shrinking a CLONE of that ref before conversion, never the workbook itself.
const SHEET_PREVIEW_ROW_CAP = 2000;
const SHEET_DOC_HEAD = `<!doctype html><html><head><meta charset="utf-8"/><style>
  body { margin:0; padding:10px; font:12px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; color:#1e293b; background:#fff; }
  table { border-collapse:collapse; width:max-content; min-width:100%; }
  td { border:1px solid #e2e8f0; padding:3px 8px; white-space:nowrap; }
  tr:nth-child(odd) { background:#f8fafc; }
</style></head><body>`;
const SHEET_DOC_FOOT = '</body></html>';

function sheetToCappedHtml(workbook, sheetName) {
  const ws = workbook.Sheets[sheetName];
  const opts = { header: SHEET_DOC_HEAD, footer: SHEET_DOC_FOOT };
  if (!ws || !ws['!ref']) {
    return { html: SHEET_DOC_HEAD + '<table></table>' + SHEET_DOC_FOOT, truncated: false, rowsShown: 0, rowsTotal: 0 };
  }
  const range = XLSX.utils.decode_range(ws['!ref']);
  const rowsTotal = range.e.r - range.s.r + 1;
  const truncated = rowsTotal > SHEET_PREVIEW_ROW_CAP;
  const endRow = truncated ? range.s.r + SHEET_PREVIEW_ROW_CAP - 1 : range.e.r;
  const cappedRef = XLSX.utils.encode_range({ s: range.s, e: { r: endRow, c: range.e.c } });
  const html = XLSX.utils.sheet_to_html({ ...ws, '!ref': cappedRef }, opts);
  return { html, truncated, rowsShown: endRow - range.s.r + 1, rowsTotal };
}

const TEXT_PREVIEW_CHAR_CAP = 200 * 1024;

function toOutput(file) {
  return { file_name: file.name, mime_type: file.mime_type, description: file.description };
}

// ---- The screen -------------------------------------------------------------

export default function ForecastAgentScreen({
  activeView,
  onSelectView,
  foundationThreadId,
  projectName,
  onNewProject,
  // Standalone entry (campaign chooser): no foundation session backs the
  // thread, so the Foundations / Execution tabs are hidden.
  hideFoundation = false,
}) {
  const [threads, setThreads] = useState([]); // [{ thread_id, title, status }]
  const [rail, setRail] = useState(true); // thread list hidden, as the original opens
  const [cur, setCur] = useState(null); // { id, title }
  const [feed, setFeed] = useState([]);
  const [card, setCard] = useState(null); // the one open question card
  const [input, setInput] = useState('');
  const [pending, setPending] = useState([]); // [{ key, file, up }]
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [drag, setDrag] = useState(false);
  const [toast, setToast] = useState(null);
  const [scrolled, setScrolled] = useState(false);
  // Welcome-screen setup, read when the first message creates the thread (#346).
  const [accountName, setAccountName] = useState('');
  const [memorySelection, setMemorySelection] = useState(undefined);
  // The preview panel.
  const [outputs, setOutputs] = useState([]);
  const [selectedFile, setSelectedFile] = useState(null);
  const [outputsRevision, setOutputsRevision] = useState(0);
  const [panelOpen, setPanelOpen] = useState(readPanelOpen);

  const abortRef = useRef(null);
  const curRef = useRef(null);
  const scrollRef = useRef(null);
  const pinnedRef = useRef(true);
  const inputRef = useRef(null);
  const pickerRef = useRef(null);
  const toastTimer = useRef(null);
  const stoppingRef = useRef(false);

  useEffect(() => {
    curRef.current = cur;
  }, [cur]);

  useEffect(() => {
    writePanelOpen(panelOpen);
  }, [panelOpen]);

  useEffect(() => {
    syncThreads();
    return () => abortRef.current?.abort();
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [feed, card]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 216)}px`;
  }, [input]);

  function showToast(message, ms = 3800) {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), ms);
  }

  function onScroll() {
    const el = scrollRef.current;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    setScrolled(el.scrollTop > 4);
  }

  async function syncThreads() {
    try {
      const rows = await listForecastThreads();
      setThreads((prev) => {
        const seen = new Set(rows.map((r) => r.thread_id));
        // A thread created this session may not be listed yet; keep it.
        return [...prev.filter((t) => !seen.has(t.thread_id) && t.local), ...rows];
      });
    } catch {
      /* the list is a convenience; the chat works without it */
    }
  }

  function applyOutputs(next) {
    setOutputs(next);
    setSelectedFile((current) =>
      current && next.some((o) => o.file_name === current) ? current : next[0]?.file_name || null,
    );
  }

  function showArtifact(fileName) {
    setSelectedFile(fileName);
    setPanelOpen(true);
  }

  async function refreshOutputs(tid) {
    try {
      const d = await getForecastThread(tid);
      if (curRef.current?.id !== tid) return;
      applyOutputs((d.outputs || []).map(toOutput));
      setOutputsRevision((r) => r + 1);
    } catch {
      /* the panel keeps what it had */
    }
  }

  function resetView() {
    abortRef.current?.abort(); // stops watching only; a running turn carries on server-side
    setFeed([]);
    setCard(null);
    setPending([]);
    setOutputs([]);
    setSelectedFile(null);
  }

  function newThread() {
    resetView();
    setCur(null);
    curRef.current = null;
    setAccountName('');
    setMemorySelection(undefined);
    inputRef.current?.focus();
  }

  async function openThread(t) {
    resetView();
    const opened = { id: t.thread_id, title: t.title || t.thread_id };
    setCur(opened);
    curRef.current = opened;
    try {
      const d = await getForecastThread(opened.id);
      if (curRef.current?.id !== opened.id) return; // the user moved on while we fetched
      const { items, openTurn, running } = replayThread(d);
      setFeed(items);
      if (openTurn) {
        const turn = items.find((i) => i.key === openTurn);
        setCard(openCard(openTurn, turn.qs.questions));
      }
      applyOutputs((d.outputs || []).map(toOutput));
      setOutputsRevision((r) => r + 1);
      const firstMessage = (d.turns || [])[0]?.user_message;
      if (firstMessage && opened.title === opened.id) setCur({ ...opened, title: titleFrom(firstMessage) });
      if (d.status === 'busy') attachLive(opened.id);
    } catch (e) {
      showToast(`Could not load thread: ${e.message}`);
    }
  }

  async function removeThread(t) {
    if (!window.confirm(`Delete “${t.title || t.thread_id}” and its files?`)) return;
    try {
      await deleteForecastThread(t.thread_id);
    } catch (e) {
      showToast(e.message);
      return;
    }
    setThreads((prev) => prev.filter((x) => x.thread_id !== t.thread_id));
    if (curRef.current?.id === t.thread_id) newThread();
    showToast('Thread deleted');
  }

  // Feed one stream into a turn. A `questions` frame opens its card.
  async function consume(frames, turnKey) {
    for await (const frame of frames) {
      setFeed((prev) => updateTurn(prev, turnKey, (turn) => applyFrame(turn, frame)));
      if (frame.type === 'questions') setCard(openCard(turnKey, frame.questions || []));
    }
  }

  function finishTurn(turnKey, tid) {
    setFeed((prev) => updateTurn(prev, turnKey, (turn) => ({ ...turn, live: false })));
    setBusy(false);
    setStopping(false);
    stoppingRef.current = false;
    abortRef.current = null;
    syncThreads();
    if (tid) refreshOutputs(tid);
  }

  // A page reloaded mid-turn: the server replays what the turn emitted, then streams the rest.
  async function attachLive(tid) {
    const turn = newTurn(true);
    setFeed((prev) => [...prev, turn]);
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await consume(streamForecastLive({ thread_id: tid, signal: controller.signal }), turn.key);
    } catch (e) {
      if (e.httpStatus === 409) {
        setFeed((prev) => prev.filter((i) => i.key !== turn.key));
        pollUntilIdle(tid);
      } else if (e.name === 'AbortError') {
        setFeed((prev) => [...prev, errorItem('Stopped watching', 'aborted', 'The turn keeps running on the server — reopen this thread to see the result.')]);
      } else {
        setFeed((prev) => [...prev, errorItem('Could not re-attach', 'client_error', e.message)]);
      }
    } finally {
      finishTurn(turn.key, tid);
    }
  }

  // The turn runs in another server process: wait for it, then reload the thread.
  function pollUntilIdle(tid) {
    showToast('The turn is running on another server process — waiting for it to finish…', 5000);
    const tick = async () => {
      if (curRef.current?.id !== tid) return;
      try {
        const d = await getForecastThread(tid);
        if (d.status !== 'busy') {
          openThread({ thread_id: tid, title: curRef.current.title });
          return;
        }
      } catch {
        /* try again */
      }
      setTimeout(tick, 5000);
    };
    setTimeout(tick, 5000);
  }

  async function ensureThread() {
    if (curRef.current) return curRef.current;
    const id = newThreadId();
    await initForecastThread({
      thread_id: id,
      account_name: accountName.trim() || undefined,
      foundation_thread_id: foundationThreadId || undefined,
      memory_selection: memorySelection,
    });
    const created = { id, title: 'New analysis' };
    setCur(created);
    curRef.current = created;
    setThreads((prev) => [{ thread_id: id, title: created.title, status: 'idle', local: true }, ...prev]);
    return created;
  }

  function addFiles(files) {
    const bad = files.filter((f) => !SUPPORTED_FILE.test(f.name));
    const ok = files.filter((f) => SUPPORTED_FILE.test(f.name));
    if (bad.length) showToast(`Not supported: ${bad.map((f) => f.name).join(', ')}`);
    if (ok.length) setPending((prev) => [...prev, ...ok.map((file) => ({ key: newKey(), file, up: false }))]);
  }

  async function send(extra = {}) {
    const text = input.trim();
    let gapAnswers = Array.isArray(extra.gap_answers) ? extra.gap_answers : null;
    if (busy || (!text && !pending.length && !gapAnswers)) return;

    // A typed reply while questions are open closes the card: only the options the
    // user actually touched are sent; the rest stay open on the thread.
    if (card) {
      if (!gapAnswers) gapAnswers = cardAnswers(card, true);
      const closed = card;
      setFeed((prev) => [
        ...updateTurn(prev, closed.turnKey, (turn) => ({ ...turn, qsState: 'settled', qsAnswers: gapAnswers })),
        answersItem(closed.questions, gapAnswers),
      ]);
      setCard(null);
    }

    setBusy(true);
    const attached = pending;
    let turnKey = null;
    let tid = null;
    try {
      const thread = await ensureThread();
      tid = thread.id;
      if (attached.length) {
        setPending((prev) => prev.map((p) => ({ ...p, up: true })));
        await uploadForecastFiles(tid, attached.map((p) => p.file));
      }
      if (text || attached.length) {
        setFeed((prev) => [...prev, userItem(text, attached.map((p) => ({ name: p.file.name, size: p.file.size })))]);
      }
      setInput('');
      setPending([]);
      if (thread.title === 'New analysis' && text) {
        const titled = { ...thread, title: titleFrom(text) };
        setCur(titled);
        curRef.current = titled;
        setThreads((prev) => prev.map((t) => (t.thread_id === tid ? { ...t, title: titled.title } : t)));
      }
      pinnedRef.current = true;

      const turn = newTurn(true);
      turnKey = turn.key;
      setFeed((prev) => [...prev, turn]);
      const controller = new AbortController();
      abortRef.current = controller;
      await consume(
        streamForecastTurn({
          thread_id: tid,
          user_message: text || (attached.length ? FILES_ONLY_MESSAGE : undefined),
          gap_answers: gapAnswers || undefined,
          signal: controller.signal,
        }),
        turn.key,
      );
    } catch (e) {
      if (e.name === 'AbortError') {
        setFeed((prev) => [...prev, errorItem('Stopped watching', 'aborted', 'The turn keeps running on the server — reopen this thread to see the result.')]);
      } else {
        setPending((prev) => prev.map((p) => ({ ...p, up: false })));
        setFeed((prev) => [...prev, errorItem('Could not send', 'client_error', e.message)]);
      }
    } finally {
      finishTurn(turnKey, tid);
      inputRef.current?.focus();
    }
  }

  // Stop the turn, not merely the watching: the interrupt lets the agent wind
  // down and the open stream still delivers its `done`. Detaching is the
  // fallback, and a second press detaches too.
  async function stop() {
    if (!busy) return;
    if (!stoppingRef.current && curRef.current) {
      stoppingRef.current = true;
      setStopping(true);
      showToast('Stopping the turn…', 4000);
      try {
        const r = await interruptForecastTurn(curRef.current.id);
        if (r.interrupted) return;
      } catch {
        /* fall through to detaching */
      }
    }
    abortRef.current?.abort();
  }

  function setPick(questionId, value, fromUser) {
    setCard((c) => ({
      ...c,
      picks: { ...c.picks, [questionId]: value || undefined },
      explicit: fromUser ? { ...c.explicit, [questionId]: true } : c.explicit,
    }));
  }

  const hasOutputs = Boolean(cur) && outputs.length > 0;
  const canSend = busy || Boolean(input.trim() || pending.length);

  return (
    <div className="h-screen flex bg-ink-50 dark:bg-slate-950">
      <Sidebar
        projectName={projectName}
        activeView={activeView}
        onSelectView={onSelectView}
        onNewProject={onNewProject}
        hideFoundation={hideFoundation}
      />
      <div className={`fc-root flex-1${rail ? ' fc-rail' : ''}`}>
        <aside className="fc-side">
          <div className="fc-side-head">
            <div className="fc-mark">G</div>
            <div className="fc-brand">
              Growvana<small>Forecasting</small>
            </div>
          </div>
          <button type="button" className="fc-new" onClick={newThread}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
            New analysis
          </button>
          <div className="fc-side-label">Threads</div>
          <div className="fc-threads">
            {threads.length === 0 && <div className="fc-side-label">No threads yet</div>}
            {threads.map((t) => (
              <div
                key={t.thread_id}
                className={`fc-thread${cur?.id === t.thread_id ? ' on' : ''}`}
                onClick={() => openThread(t)}
              >
                <span className="t-name">{t.title || t.thread_id}</span>
                {t.status === 'busy' && <span className="t-live" title="A turn is running" />}
                <button
                  type="button"
                  className="t-del"
                  title="Delete thread"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeThread(t);
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                </button>
              </div>
            ))}
          </div>
        </aside>

        <div className="fc-main">
          <div className={`fc-top${scrolled ? ' scrolled' : ''}`}>
            <button type="button" className="fc-icon-btn" title="Toggle threads" onClick={() => setRail((r) => !r)}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M3.5 6h17M3.5 12h17M3.5 18h17" /></svg>
            </button>
            <div className="title">
              {cur ? (
                <>
                  {cur.title} <span>· {cur.id}</span>
                </>
              ) : (
                'New analysis'
              )}
            </div>
          </div>

          <div className="fc-scroll" ref={scrollRef} onScroll={onScroll}>
            {!cur && (
              <Welcome
                onStarter={(text) => {
                  setInput(text);
                  inputRef.current?.focus();
                }}
                accountName={accountName}
                onAccountName={setAccountName}
                onMemoryChange={setMemorySelection}
              />
            )}
            {cur && (
              <div className="fc-feed">
                {feed.map((item) => (
                  <FeedItem
                    key={item.key}
                    item={item}
                    card={card && card.turnKey === item.key ? card : null}
                    busy={busy}
                    onPick={setPick}
                    onOther={(qid, shown, text) =>
                      setCard((c) => ({
                        ...c,
                        otherShown: { ...c.otherShown, [qid]: shown },
                        otherText: { ...c.otherText, [qid]: text },
                      }))
                    }
                    onContinue={() => card && send({ gap_answers: cardAnswers(card, false) })}
                    onOpenFile={showArtifact}
                    threadId={cur.id}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="fc-composer-wrap">
            <div
              className={`fc-composer${drag ? ' drag' : ''}`}
              onDragEnter={(e) => {
                e.preventDefault();
                setDrag(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDrag(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDrag(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDrag(false);
                if (e.dataTransfer?.files?.length) addFiles([...e.dataTransfer.files]);
              }}
            >
              {pending.length > 0 && (
                <div className="fc-pending">
                  {pending.map((p) => (
                    <div key={p.key} className={`fc-pend${p.up ? ' up' : ''}`}>
                      <span className="p-n">{p.file.name}</span>
                      <span className="fc-size">{fmtBytes(p.file.size)}</span>
                      <button
                        type="button"
                        className="p-x"
                        title="Remove"
                        disabled={p.up}
                        onClick={() => setPending((prev) => prev.filter((x) => x.key !== p.key))}
                      >
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="fc-input-row">
                <button type="button" className="fc-icon-btn" title="Attach exports" onClick={() => pickerRef.current?.click()}>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M21.4 11.1l-8.9 8.9a5.6 5.6 0 01-7.9-7.9l8.5-8.5a3.7 3.7 0 015.3 5.3l-8.5 8.5a1.9 1.9 0 01-2.6-2.6l7.8-7.8" /></svg>
                </button>
                <textarea
                  ref={inputRef}
                  className="fc-input"
                  rows={1}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (!busy) send();
                    }
                  }}
                  placeholder={
                    card
                      ? 'Answer above, or reply here — a reply answers the questions too…'
                      : 'Ask about last week, or ask for a forecast…'
                  }
                />
                <button
                  type="button"
                  className={`fc-send${busy ? ' stop' : ''}`}
                  title={busy ? (stopping ? 'Stopping…' : 'Stop') : 'Send'}
                  disabled={!canSend}
                  onClick={() => (busy ? stop() : send())}
                >
                  {busy ? (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" /></svg>
                  )}
                </button>
              </div>
            </div>
            <div className="fc-hint">
              <span>
                <kbd>Enter</kbd> send · <kbd>Shift</kbd>+<kbd>Enter</kbd> newline
              </span>
              <span>xlsx · xls · csv · pdf · pptx · docx</span>
              {cur && <span className="tid">{cur.id}</span>}
            </div>
          </div>
          <input
            ref={pickerRef}
            type="file"
            multiple
            hidden
            accept={FILE_ACCEPT}
            onChange={(e) => {
              addFiles([...e.target.files]);
              e.target.value = '';
            }}
          />
          <div className={`fc-toast${toast ? ' on' : ''}`}>{toast}</div>
        </div>

        {hasOutputs && panelOpen && (
          <ArtifactPanel
            outputs={outputs}
            selectedFile={selectedFile}
            onSelect={showArtifact}
            onCollapse={() => setPanelOpen(false)}
            threadId={cur.id}
            busy={busy}
            refreshTick={outputsRevision}
          />
        )}
        {hasOutputs && !panelOpen && (
          <ArtifactRail
            outputs={outputs}
            selectedFile={selectedFile}
            onExpand={() => setPanelOpen(true)}
            onSelect={showArtifact}
          />
        )}
      </div>
    </div>
  );
}

const BOLT = (
  <svg className="s-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M13 2.5L4.5 13.5H11l-1 8 8.5-11H12z" /></svg>
);

function Welcome({ onStarter, accountName, onAccountName, onMemoryChange }) {
  return (
    <div className="fc-welcome">
      <h1>
        Your Amazon <em>forecasting</em> analyst.
      </h1>
      <p>
        Send Vendor Central or Seller Central exports and ask in your own words. I read the files,
        choose a method, and build the workbook.
      </p>
      <div className="fc-starters">
        {STARTERS.map(([title, detail]) => (
          <button key={title} type="button" className="fc-starter" onClick={() => onStarter(`${title} — ${detail}`)}>
            {BOLT}
            <span>
              <b>{title}</b>
              {detail}
            </span>
          </button>
        ))}
      </div>
      <div className="fc-setup">
        <label htmlFor="fc-account">Account name (optional)</label>
        <input
          id="fc-account"
          type="text"
          value={accountName}
          placeholder="e.g. Naturade"
          onChange={(e) => onAccountName(e.target.value)}
        />
        <MemoryPicker className="mt-4" onChange={onMemoryChange} />
      </div>
    </div>
  );
}

function MarkdownLink({ node, ...props }) {
  return <a {...props} target="_blank" rel="noreferrer" />;
}

const MARKDOWN_COMPONENTS = { a: MarkdownLink };

function Prose({ raw, caret }) {
  return (
    <div className="fc-prose">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>
        {raw}
      </ReactMarkdown>
      {caret && <span className="fc-caret" />}
    </div>
  );
}

function FileChip({ name, size }) {
  return (
    <span className="fc-att">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2.5H6.5A1.5 1.5 0 005 4v16a1.5 1.5 0 001.5 1.5h11A1.5 1.5 0 0019 20V7.5z" /><path d="M14 2.5V8h5" /></svg>
      <span>{name}</span>
      {size != null && <span className="fc-size">{fmtBytes(size)}</span>}
    </span>
  );
}

function FeedItem({ item, card, busy, onPick, onOther, onContinue, onOpenFile, threadId }) {
  if (item.kind === 'meta') {
    return (
      <div className="fc-turn">
        <div className="fc-usage">
          <span><b>status</b> {item.status}</span>
          <span><b>turns</b> {item.turns}</span>
          <span><b>spent</b> ${item.spent.toFixed(2)}</span>
          <span><b>files in</b> {item.filesIn}</span>
          <span><b>files out</b> {item.filesOut}</span>
        </div>
      </div>
    );
  }
  if (item.kind === 'user') {
    return (
      <div className="fc-from-user">
        <div className="fc-bubble">
          {item.text}
          {item.files.length > 0 && (
            <div className="fc-atts">
              {item.files.map((f, i) => (
                <FileChip key={i} name={f.name} size={f.size} />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }
  if (item.kind === 'answers') {
    return (
      <div className="fc-from-user">
        <div className="fc-bubble fc-ans">
          {item.questions.length === 0 && <div className="ans-l">Go ahead with these.</div>}
          {item.questions.map((q, i) => {
            const a = (item.answers[i] || []).filter(Boolean);
            return (
              <div key={q.id || i} className="ans-l">
                <span className="ans-k">{q.gap || `Q${i + 1}`}</span>
                <span className={a.length ? undefined : 'ans-open'}>{a.length ? a.join(', ') : 'not answered'}</span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }
  if (item.kind === 'error') {
    return <ErrCard status={item.status} code={item.code} message={item.message} />;
  }
  return (
    <AssistantTurn
      turn={item}
      card={card}
      busy={busy}
      onPick={onPick}
      onOther={onOther}
      onContinue={onContinue}
      onOpenFile={onOpenFile}
      threadId={threadId}
    />
  );
}

function AssistantTurn({ turn, card, busy, onPick, onOther, onContinue, onOpenFile, threadId }) {
  const blocks = turn.blocks;
  const lastIndex = blocks.length - 1;
  return (
    <div className="fc-turn">
      <div className="fc-who">
        <span className="dot" />
        Analyst
      </div>
      {blocks.length === 0 && turn.live && <Prose raw="" caret />}
      {blocks.map((b, i) => {
        const isLast = i === lastIndex;
        if (b.type === 'prose') return <Prose key={i} raw={b.raw} caret={turn.live && isLast} />;
        if (b.type === 'acts') return <ActsCard key={i} items={b.items} working={turn.live && isLast} />;
        if (b.type === 'file') return <FileCard key={i} file={b.file} threadId={threadId} onOpen={onOpenFile} />;
        if (b.type === 'error') return <ErrCard key={i} status={b.status} code={b.code} message={b.message} />;
        return null;
      })}
      {turn.qs && (
        <QuestionsCard
          qs={turn.qs}
          settled={turn.qsState === 'settled' || !card}
          answers={turn.qsAnswers}
          card={card}
          busy={busy}
          onPick={onPick}
          onOther={onOther}
          onContinue={onContinue}
        />
      )}
      {turn.usage && <UsageRow usage={turn.usage} />}
    </div>
  );
}

function ActsCard({ items, working }) {
  const [open, setOpen] = useState(false);
  const last = items[items.length - 1];
  const now = working
    ? last.denied
      ? `Refused: ${last.label}`
      : last.label
    : `${items.length} step${items.length === 1 ? '' : 's'}`;
  return (
    <div className={`fc-acts${open ? ' open' : ''}`}>
      <button type="button" className="fc-acts-head" onClick={() => setOpen((o) => !o)}>
        <span className="caret-i">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M9 5l7 7-7 7" /></svg>
        </span>
        {working && <span className="fc-spin" />}
        <span className="now">{now}</span>
        <span className="n">{items.length}</span>
      </button>
      {open && (
        <div className="fc-acts-body">
          {items.map((it, i) => (
            <div key={i} className={`fc-act${it.denied ? ' denied' : ''}`}>
              <span className="fc-act-t">{it.tool.replace(/^mcp__growvana__/, '')}</span>
              <div className="fc-act-w">
                <div className="fc-act-l">{it.label}</div>
                {it.summary && <div className="fc-act-c">{it.summary}</div>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// A deliverable: clicking the card opens it in the preview panel; the arrow downloads it.
function FileCard({ file, threadId, onOpen }) {
  const url = forecastOutputUrl(threadId, file.name);
  return (
    <div className="fc-file" role="button" tabIndex={0} onClick={() => onOpen(file.name)} onKeyDown={(e) => e.key === 'Enter' && onOpen(file.name)}>
      <span className="f-ico">
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M14 2.5H6.5A1.5 1.5 0 005 4v16a1.5 1.5 0 001.5 1.5h11A1.5 1.5 0 0019 20V7.5z" /><path d="M14 2.5V8h5M8.5 13h7M8.5 17h4.5" /></svg>
      </span>
      <div className="f-w">
        <div className="f-n">{file.name}</div>
        <div className="f-d">{file.description || (file.kind || 'deliverable').replace(/_/g, ' ')}</div>
      </div>
      <span className="f-s">{fmtBytes(file.size_bytes || 0)}</span>
      <a className="f-dl" href={url} download={file.name} title="Download" onClick={(e) => e.stopPropagation()}>
        <IconDownload width={15} height={15} />
      </a>
    </div>
  );
}

function BriefBlock({ cls, title, lines }) {
  return (
    <div className={`fc-brief-b ${cls}`}>
      <div className="fc-brief-h">{title}</div>
      <ul>
        {lines.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ul>
    </div>
  );
}

// The intent brief and its questions. Open: the recommended option preselected
// and tagged, "Other…" for a typed answer, Continue / "Go with these" sending
// the picks. Closed: only what was chosen, or a note that nothing was.
function QuestionsCard({ qs, settled, answers, card, busy, onPick, onOther, onContinue }) {
  const { questions, brief } = qs;
  const understanding = brief.understanding || [];
  const assumptions = brief.assumptions || [];
  const missing = brief.missing || [];
  const hasBrief = understanding.length || assumptions.length || missing.length;
  const anyAnswer = (answers || []).some((a) => (a || [])[0]);
  const count = questions.length ? `${questions.length} question${questions.length === 1 ? '' : 's'}` : 'nothing to decide';
  const status = settled ? (anyAnswer ? 'answered · ' : 'not answered · ') : '';
  return (
    <div className={`fc-qs${settled ? ' settled' : ''}`}>
      <div className="fc-qs-head">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="9" /><path d="M9.6 9.2a2.5 2.5 0 114.3 1.7c-.9.8-1.9 1.2-1.9 2.4M12 17v.3" /></svg>
        Before I build this
        <span className="qs-n">{status + count}</span>
      </div>
      {hasBrief ? (
        <div className="fc-brief">
          {understanding.length > 0 && <BriefBlock cls="read" title="What I understood" lines={understanding} />}
          {missing.length > 0 && <BriefBlock cls="miss" title="Not in the files" lines={missing} />}
          {assumptions.length > 0 && <BriefBlock cls="assume" title="What I'll assume" lines={assumptions} />}
        </div>
      ) : null}
      {questions.map((q, i) => {
        const options = q.options || [];
        const chosen = settled ? (answers?.[i] || [])[0] : card?.picks[q.id];
        const otherShown = !settled && card?.otherShown[q.id];
        const otherText = card?.otherText[q.id] || '';
        const otherActive = !settled && chosen && !options.includes(chosen);
        return (
          <div key={q.id || i} className="fc-q">
            <div className="fc-q-gap">
              <span className="q-n">{`${i + 1}/${questions.length}`}</span>
              {q.gap || ''}
            </div>
            <div className="fc-q-t">{q.question}</div>
            <div className="fc-opts">
              {options
                .filter((o) => !settled || o === chosen)
                .map((o) => (
                  <button
                    key={o}
                    type="button"
                    className={`fc-opt${o === chosen ? ' on' : ''}`}
                    onClick={() => {
                      if (settled) return;
                      onOther(q.id, false, otherText);
                      onPick(q.id, o, true);
                    }}
                  >
                    {o}
                    {o === q.recommended && !settled && <span className="rec">Recommended</span>}
                  </button>
                ))}
              {settled && chosen && !options.includes(chosen) && (
                <button type="button" className="fc-opt other on">{chosen}</button>
              )}
              {!settled && (
                <button
                  type="button"
                  className={`fc-opt other${otherActive || otherShown ? ' on' : ''}`}
                  onClick={() => {
                    onOther(q.id, true, otherText);
                    onPick(q.id, otherText.trim() || null, true);
                  }}
                >
                  Other…
                </button>
              )}
            </div>
            {otherShown && (
              <input
                className="fc-other-in"
                placeholder="Type your answer…"
                maxLength={300}
                autoFocus
                value={otherText}
                onChange={(e) => {
                  onOther(q.id, true, e.target.value);
                  onPick(q.id, e.target.value.trim() || null, true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onContinue();
                  }
                }}
              />
            )}
          </div>
        );
      })}
      {settled && questions.length > 0 && !anyAnswer && (
        <div className="fc-qs-note">Not answered — these are still open, and the agent works from your reply.</div>
      )}
      {!settled && (
        <div className="fc-qs-foot">
          <button type="button" className="fc-btn" disabled={busy} onClick={onContinue}>
            {questions.length ? 'Continue' : 'Go'}
          </button>
          {questions.length > 0 && (
            <button type="button" className="fc-btn ghost" disabled={busy} onClick={onContinue}>
              Go with these
            </button>
          )}
          <span className="fc-q-gap">
            {questions.length
              ? "Anything you don't change is sent as the recommended option."
              : 'Or just tell me what to change.'}
          </span>
        </div>
      )}
    </div>
  );
}

function UsageRow({ usage }) {
  const bits = [];
  if (usage.turns != null) bits.push(['steps', usage.turns]);
  if (usage.tool_calls != null) bits.push(['tools', usage.tool_calls]);
  if (usage.duration_s != null) bits.push(['time', fmtDuration(usage.duration_s)]);
  if (usage.cost_usd != null) bits.push(['cost', `$${Number(usage.cost_usd).toFixed(4)}`]);
  const stopped = usage.subtype && usage.subtype !== 'success' ? usage.subtype : null;
  if (!bits.length && !stopped) return null;
  return (
    <div className="fc-usage">
      {bits.map(([k, v]) => (
        <span key={k}>
          <b>{k}</b> {v}
        </span>
      ))}
      {stopped && (
        <span className="stopped">
          <b>stopped</b> {stopped}
        </span>
      )}
    </div>
  );
}

function ErrCard({ status, code, message }) {
  return (
    <div className="fc-err">
      <div className="e-h">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 8.5v5M12 16.6v.3" /><circle cx="12" cy="12" r="9" /></svg>
        {status || 'Error'}
      </div>
      <div>{message || ''}</div>
      <div className="e-c">{code || ''}</div>
    </div>
  );
}

// ---- The preview panel --------------------------------------------------------
//
// Every output is `{ file_name, mime_type }`. A file's bytes come only from
// `forecastOutputUrl(threadId, file_name)`, the backend's download route.

function ArtifactRail({ outputs, selectedFile, onExpand, onSelect }) {
  return (
    <aside className="w-12 shrink-0 flex flex-col items-center gap-1 py-2 border-l border-ink-200 dark:border-slate-800 bg-white dark:bg-slate-900">
      <button
        type="button"
        onClick={onExpand}
        title="Show files"
        aria-label="Show files"
        className="w-8 h-8 rounded-md grid place-items-center text-ink-500 dark:text-slate-400 hover:bg-ink-100 dark:hover:bg-slate-800"
      >
        <IconArrowLeft width={14} height={14} />
      </button>
      <div className="w-6 border-t border-ink-200 dark:border-slate-800 my-1" />
      {outputs.map((out) => {
        const active = out.file_name === selectedFile;
        return (
          <button
            key={out.file_name}
            type="button"
            onClick={() => onSelect(out.file_name)}
            title={out.file_name}
            aria-label={`Open ${out.file_name}`}
            className={[
              'w-8 h-8 rounded-md grid place-items-center',
              active
                ? 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-400'
                : 'text-ink-500 dark:text-slate-400 hover:bg-ink-100 dark:hover:bg-slate-800',
            ].join(' ')}
          >
            <IconChart width={15} height={15} />
          </button>
        );
      })}
    </aside>
  );
}

function ArtifactPanel({ outputs, selectedFile, onSelect, onCollapse, threadId, busy, refreshTick }) {
  const selected = outputs.find((o) => o.file_name === selectedFile) || outputs[0];
  return (
    <aside className="w-[45%] min-w-[420px] shrink-0 flex flex-col border-l border-ink-200 dark:border-slate-800 bg-ink-50 dark:bg-slate-950">
      <div className="flex items-center gap-2 border-b border-ink-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2">
        <div className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto">
          {outputs.map((out) => {
            const active = selected && out.file_name === selected.file_name;
            return (
              <button
                key={out.file_name}
                type="button"
                onClick={() => onSelect(out.file_name)}
                title={out.description || out.file_name}
                className={[
                  'shrink-0 max-w-[220px] inline-flex items-center gap-1.5 text-[12px] px-2.5 py-1.5 rounded-md border',
                  active
                    ? 'border-emerald-400 dark:border-emerald-500/60 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                    : 'border-ink-200 dark:border-slate-700 text-ink-600 dark:text-slate-300 hover:bg-ink-50 dark:hover:bg-slate-800',
                ].join(' ')}
              >
                <IconChart width={13} height={13} />
                <span className="truncate">{out.file_name}</span>
              </button>
            );
          })}
        </div>
        {selected && (
          <a
            href={forecastOutputUrl(threadId, selected.file_name)}
            download={selected.file_name}
            className="shrink-0 inline-flex items-center gap-1.5 text-[12px] px-2.5 py-1.5 rounded-md bg-emerald-600 text-white font-medium hover:bg-emerald-700"
          >
            <IconDownload width={13} height={13} />
            Download
          </a>
        )}
        <button
          type="button"
          onClick={onCollapse}
          title="Collapse"
          aria-label="Collapse files"
          className="shrink-0 w-8 h-8 rounded-md grid place-items-center text-ink-500 dark:text-slate-400 hover:bg-ink-100 dark:hover:bg-slate-800"
        >
          <IconArrowRight width={14} height={14} />
        </button>
      </div>
      <div className="flex-1 min-h-0 p-3">
        {selected ? (
          <FilePreview key={selected.file_name} output={selected} threadId={threadId} busy={busy} refreshTick={refreshTick} />
        ) : (
          <div className="h-full grid place-items-center text-[12px] text-ink-400 dark:text-slate-500">No file selected</div>
        )}
      </div>
    </aside>
  );
}

const ARTIFACT_SHELL =
  'h-full flex flex-col min-h-0 rounded-md bg-white dark:bg-slate-900 border border-ink-200 dark:border-slate-700 overflow-hidden';

// Fetches and renders ONE file. `busy` holds off every fetch until the current
// turn ends; `refreshTick` re-fetches after a turn, since a rebuilt file keeps its name.
function FilePreview({ output, threadId, busy, refreshTick }) {
  const { file_name, mime_type } = output;
  const kind = previewKind(file_name, mime_type);
  const downloadUrl = forecastOutputUrl(threadId, file_name);

  const [loading, setLoading] = useState(kind === 'sheet' || kind === 'text');
  const [error, setError] = useState(null);
  const [workbook, setWorkbook] = useState(null);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [text, setText] = useState('');
  const [textTruncated, setTextTruncated] = useState(false);

  useEffect(() => {
    if (busy) return;
    if (kind !== 'sheet' && kind !== 'text') return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const res = await fetch(downloadUrl, { headers: apiKeyHeader() });
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        if (kind === 'sheet') {
          const buf = await res.arrayBuffer();
          const wb = XLSX.read(buf, { type: 'array', cellStyles: false });
          if (cancelled) return;
          setWorkbook(wb);
          setSheetIndex(0);
        } else {
          const full = await res.text();
          if (cancelled) return;
          const capped = full.length > TEXT_PREVIEW_CHAR_CAP;
          setText(capped ? full.slice(0, TEXT_PREVIEW_CHAR_CAP) : full);
          setTextTruncated(capped);
        }
      } catch (e) {
        if (!cancelled) setError(e.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [downloadUrl, kind, refreshTick, busy]);

  if (kind === 'pdf') {
    return (
      <div className={ARTIFACT_SHELL}>
        <iframe title={file_name} src={downloadUrl} className="block w-full flex-1 min-h-0 bg-white" style={{ border: 0 }} />
      </div>
    );
  }

  if (kind === 'other') {
    return (
      <div className={`${ARTIFACT_SHELL} grid place-items-center gap-2 text-[12px] text-ink-400 dark:text-slate-500 text-center px-6`}>
        <div>No preview is available for {file_name}.</div>
        <div className="flex items-center gap-3">
          <a href={downloadUrl} target="_blank" rel="noreferrer" className="text-brand-600 dark:text-brand-400 hover:underline">Open</a>
          <a href={downloadUrl} download={file_name} className="text-brand-600 dark:text-brand-400 hover:underline">Download</a>
        </div>
      </div>
    );
  }

  if (busy) {
    return <div className={`${ARTIFACT_SHELL} grid place-items-center text-[12px] text-ink-400 dark:text-slate-500`}>Waiting for the turn to finish…</div>;
  }

  if (loading) {
    return <div className={`${ARTIFACT_SHELL} grid place-items-center text-[12px] text-ink-400 dark:text-slate-500`}>Loading {file_name}…</div>;
  }

  if (error) {
    return (
      <div className={`${ARTIFACT_SHELL} grid place-items-center gap-2 text-[12px] text-rose-600 dark:text-rose-400 text-center px-6`}>
        <div>Could not load {file_name}: {error}</div>
        <a href={downloadUrl} target="_blank" rel="noreferrer" className="text-brand-600 dark:text-brand-400 hover:underline">Open directly</a>
      </div>
    );
  }

  if (kind === 'sheet') {
    if (!workbook) return null;
    const sheetNames = workbook.SheetNames;
    const activeIndex = Math.min(sheetIndex, sheetNames.length - 1);
    const activeName = sheetNames[activeIndex];
    const { html, truncated, rowsShown, rowsTotal } = sheetToCappedHtml(workbook, activeName);
    return (
      <div className={ARTIFACT_SHELL}>
        {sheetNames.length > 1 && (
          <div className="flex items-center gap-1 px-2 py-1.5 border-b border-ink-200 dark:border-slate-800 overflow-x-auto shrink-0">
            {sheetNames.map((name, i) => (
              <button
                key={name}
                type="button"
                onClick={() => setSheetIndex(i)}
                className={[
                  'shrink-0 text-[11.5px] px-2.5 py-1 rounded-md border',
                  i === activeIndex
                    ? 'border-emerald-400 dark:border-emerald-500/60 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                    : 'border-ink-200 dark:border-slate-700 text-ink-600 dark:text-slate-300 hover:bg-ink-50 dark:hover:bg-slate-800',
                ].join(' ')}
              >
                {name}
              </button>
            ))}
          </div>
        )}
        {truncated && (
          <div className="px-3 py-1 text-[11px] text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-500/10 border-b border-ink-200 dark:border-slate-800 shrink-0">
            Showing first {rowsShown.toLocaleString()} of {rowsTotal.toLocaleString()} rows.
          </div>
        )}
        <iframe title={`${file_name} — ${activeName}`} srcDoc={html} sandbox="" className="block w-full flex-1 min-h-0 bg-white" style={{ border: 0 }} />
      </div>
    );
  }

  return (
    <div className={`${ARTIFACT_SHELL} overflow-auto p-3`}>
      {textTruncated && <div className="mb-2 text-[11px] text-amber-700 dark:text-amber-400">Showing the first 200 KB of {file_name}.</div>}
      <pre className="text-[12px] whitespace-pre-wrap break-words text-ink-800 dark:text-slate-200">{text}</pre>
    </div>
  );
}
