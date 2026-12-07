import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import Sidebar from './Sidebar.jsx';
import Composer from './Composer.jsx';
import GapQuestions, { gapStillOpen } from './GapQuestions.jsx';
import ThreadOverridePanel from './ThreadOverridePanel.jsx';
import { ChatMessageItem } from './MessageRenderers.jsx';
import {
  initEmailAgent,
  initEmailAgentWithPdf,
  streamEmailAgent,
} from '../lib/emailAgentApi.js';
import BlueprintPicker from './BlueprintPicker.jsx';
import MemoryPicker from './MemoryPicker.jsx';
import { useNewThread, useThreadNav, useThreadResume } from '../lib/threadNav.jsx';
import { buildWebhookRequest, subscribeProgress } from '../lib/webhookBus.js';
import {
  IconArrowLeft,
  IconSparkle,
  IconCompass,
  IconBook,
  IconMail,
  IconCheck,
  IconImage,
  IconX,
  IconLink,
  IconPlus,
  IconDoc,
} from './icons.jsx';

const TABS = [
  { id: 'strategy', label: 'Strategy', icon: IconCompass, hint: 'Plan from the CMO' },
  { id: 'content', label: 'Content', icon: IconBook, hint: 'Generated copy' },
  { id: 'design', label: 'Design', icon: IconMail, hint: 'Rendered HTML' },
  { id: 'images', label: 'Images', icon: IconImage, hint: 'Images this campaign can use' },
];

// `images`: the campaign's images grouped by where they came from, each
// `{ image_id, image_url, title, description }`. `/init` gives the
// homepage ones; each turn's `done` gives the images THAT turn attached, which are
// appended. `image_id` (`image-5`) is what the agent calls it, like a file's
// `attachment_id` (`att-4`); "Mention" puts `[image-5]` / `[att-4]` in the message.
// `generated` holds the images the designer rendered for this campaign; it arrives on
// `/init`, `GET` and `done` like the others. `webpage` holds the images taken from a
// webpage the user shared in the chat, each with the `page_url` it came from.
const NO_IMAGES = { homepage: [], attachment: [], generated: [], webpage: [] };

function asImages(images) {
  return {
    homepage: images?.homepage || [],
    attachment: images?.attachment || [],
    generated: images?.generated || [],
    webpage: images?.webpage || [],
  };
}

// Appends what a turn added, skipping any already shown (a re-sent file).
function mergeByKey(prev, added, key) {
  const seen = new Set(prev.map((x) => x[key]));
  return [...prev, ...(added || []).filter((x) => !seen.has(x[key]))];
}

// Steps in step order. Copy writers run in parallel, so webhooks for step 3 can
// arrive before step 1's; a new step is appended, then the list is sorted.
function sortSteps(steps) {
  return [...(steps || [])].sort((a, b) => (a.step_number ?? 0) - (b.step_number ?? 0));
}

// Only the steps a plan still has. After a plan edit removes a step, its copy and
// design are gone on the server, but the webhook handlers only add or update steps.
function keepPlannedSteps(list, plan) {
  const planned = plan?.sequence_email_plan?.steps;
  if (!list?.sequence || !planned) return list;
  const numbers = new Set(planned.map((s) => s.step_number));
  return { ...list, sequence: list.sequence.filter((s) => numbers.has(s.step_number)) };
}

// One toast per thing being worked on: a newer message replaces the older one for
// the same plan, email or design instead of stacking (a 4-email batch sent ~24).
function toastGroup(stage, data) {
  if (stage.startsWith('email.plan') || stage === 'email.segmentation_strategy' || stage === 'email.warnings') {
    return 'plan';
  }
  if (stage === 'email.html') return 'design';
  return `copy-${data?.step_number ?? 'single'}`;
}

function newTaskId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'task-' + Math.random().toString(36).slice(2, 10);
}

function useSplit(initial = 460, min = 360, max = 720) {
  const [w, setW] = useState(initial);
  const draggingRef = useRef(false);
  const startRef = useRef({ x: 0, w: 0 });

  const onDown = (e) => {
    draggingRef.current = true;
    startRef.current = { x: e.clientX, w };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  useEffect(() => {
    const onMove = (e) => {
      if (!draggingRef.current) return;
      const dx = e.clientX - startRef.current.x;
      const next = Math.max(min, Math.min(max, startRef.current.w + dx));
      setW(next);
    };
    const onUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [min, max]);

  return [w, onDown];
}

export default function EmailAgentBuilderScreen({
  threadId,
  onBack,
  onGoToFoundations,
  onSelectView,
  overrideThreadId,
  setOverrideThreadId,
  effectiveThreadId,
  projectName,
  onNewProject,
  isActive = true,
  // PDF flow: when set, this is the response from /email-agent/init_with_pdf
  // ({ thread_id, ai_message, questions }). The screen seeds messages +
  // gapQuestions from it and SKIPS its own /email-agent/init call (the
  // email-side checkpoint is already populated, and /init's phase-1
  // lookup would 400 for this thread).
  preInitedResult = null,
  hideFoundation = false,
  // The Foundation thread this campaign reads brand context from. Defaults to
  // `threadId`, which is what a project session has always used — one id, two
  // checkpoint prefixes. It is passed SEPARATELY only when the user picked an
  // existing Blueprint instead of building one in this session.
  foundationThreadId,
  // This thread ALREADY EXISTS — the app restored it after a reload rather than
  // creating it. Init must not run: the thread has been opened once already, and
  // opening it again would either be refused or add a second opening message. The
  // conversation is read back instead.
  existingThread = false,
}) {
  const taskIdRef = useRef(newTaskId());
  const taskId = taskIdRef.current;

  // 'ready' by default, NOT 'setup': entering this screen inside a project has
  // always opened the campaign straight away against that project's Foundation, and
  // that stays true. The setup step exists for + New, where there is a real choice
  // to make about where brand context comes from.
  const [phase, setPhase] = useState('ready'); // 'setup' | 'ready'
  const [pickedBlueprintId, setPickedBlueprintId] = useState('');
  const [pdfFile, setPdfFile] = useState(null);
  // undefined = the agent's default; see lib/memoryApi.js.
  const [memorySelection, setMemorySelection] = useState(undefined);

  const [initLoading, setInitLoading] = useState(false);
  const [initError, setInitError] = useState(null);
  const [blueprintMissing, setBlueprintMissing] = useState(false);

  const [messages, setMessages] = useState([]);
  const [gapQuestions, setGapQuestions] = useState([]);
  const [streamingText, setStreamingText] = useState(null);
  const [typing, setTyping] = useState(false);
  const [turnError, setTurnError] = useState(null);

  // Latest committed generation. The done frame ships email_plan / content /
  // html each only when produced THIS turn — we PRESERVE prior values when
  // a key arrives null, so e.g. a content-only revision leaves the previously
  // rendered HTML on the design tab.
  //   latestContent: { kind, single, sequence }  (copy-only, no email_html)
  //   latestHtml:    { kind, single (string), sequence ([{step_number, email_html}]) }
  const [latestPlan, setLatestPlan] = useState(null);
  const [latestContent, setLatestContent] = useState(null);
  const [latestHtml, setLatestHtml] = useState(null);

  const [activeTab, setActiveTab] = useState('strategy');
  const [campaignImages, setCampaignImages] = useState(NO_IMAGES);
  // Non-image files attached in the chat, as the agent described them.
  const [campaignFiles, setCampaignFiles] = useState([]);
  // A "Mention" click on an image or file: the Composer adds `[image-5]` / `[att-4]`.
  const [mention, setMention] = useState(null);
  const mentionInMessage = useCallback(
    (id) => setMention({ text: `[${id}]`, key: `${id}-${Date.now()}` }),
    []
  );
  // Tracks which node is currently drafting this turn. Set on the first
  // `email_plan_drafting` / `email_content_drafting` / `email_design_drafting`
  // SSE frame and cleared on `done`. Each node is a ReAct loop so the event re-fires per
  // re-entry — we dedupe by storing only the last `name` seen.
  const [draftingAgent, setDraftingAgent] = useState(null);
  const [webhookToasts, setWebhookToasts] = useState([]);
  const [chatW, onSplitDown] = useSplit(460, 360, 720);

  // `group` (optional): a toast of the same group REPLACES the one on screen and
  // restarts its 4 s, so each email shows one changing toast rather than a pile.
  const toastTimers = useRef({});
  const pushToast = useCallback((msg, group) => {
    const id = group ?? Date.now() + Math.random();
    clearTimeout(toastTimers.current[id]);
    setWebhookToasts((prev) => [...prev.filter((t) => t.id !== id).slice(-4), { id, text: msg }]);
    toastTimers.current[id] = setTimeout(() => {
      setWebhookToasts((prev) => prev.filter((t) => t.id !== id));
      delete toastTimers.current[id];
    }, 4000);
  }, []);

  const abortRef = useRef(null);
  const scrollRef = useRef(null);
  // Tracks the thread_id we've already kicked off init for. StrictMode
  // double-invokes effects in dev; without this guard `/email-agent/init`
  // fires twice on mount.
  const initedThreadRef = useRef(null);

  // ---------------------------------------------------------------------------
  // Reopening a past campaign.
  //
  // `GET /threads/email/{id}` hands back the same keys the `done` frame carries, so
  // the plan, the copy and the markup go through the SAME setters a finished turn
  // uses. The one difference is what null means: on `done` it is "that node did not
  // run this turn, keep what you have", and here it is "this thread has none".
  // ---------------------------------------------------------------------------
  const { bumpThreads } = useThreadNav();
  // Which thread is actually on screen. It starts as the one the app handed us and
  // changes when a past campaign is reopened, so every turn below sends the right id.
  const [openThreadId, setOpenThreadId] = useState(threadId);
  useEffect(() => setOpenThreadId(threadId), [threadId]);

  function applyThread(t) {
    setOpenThreadId(t.thread_id);
    // Stops the init effect from firing for this thread — it has already been
    // inited, and calling /init again on a live thread is not what reopening means.
    initedThreadRef.current = t.thread_id;
    setMessages(
      (t.messages || []).map((m) => ({ role: m.role, content: m.content, time: null })),
    );
    // The card is shown once, at the start of the thread, and never again once
    // submitted — the whole list, so answers stay aligned with their questions.
    setGapQuestions(gapStillOpen(t, 'Here are my gap answers') ? t.questions || [] : []);
    setLatestPlan(t.email_plan || null);
    setLatestContent(t.content || null);
    setLatestHtml(t.html || null);
    setCampaignImages(asImages(t.images));
    setCampaignFiles(t.files || []);
    setInitError(null);
    setBlueprintMissing(false);
    setTurnError(null);
    // Open on the furthest thing this campaign actually got to, so reopening lands
    // on the work rather than on an empty first tab.
    setActiveTab(t.html ? 'design' : t.content ? 'content' : 'strategy');
  }

  const {
    loading: resumeLoading,
    error: resumeError,
    notFound: resumeNotFound,
    markLoaded,
  } = useThreadResume('email', {
    apply: applyThread,
    // THIS thread, not whichever one the browser last had: the app hands this screen
    // its project thread and every turn streams to it. Only while the user is
    // actually in this view, because the init effect below has the same guard and
    // the two must not disagree about which thread is being opened.
    boundThreadId: isActive ? threadId : undefined,
    // Only restore into an empty screen. This component stays MOUNTED behind the
    // other agents' views, so a restore firing over a campaign in progress would
    // replace work the user can still see. A fresh `/init` also fills `messages`,
    // which is what stops this replacing an opening message that just arrived.
    shouldRecall: () => messages.length === 0,
  });

  // + New on this agent's thread list: a second campaign for the SAME brand. Unlike
  // PDP and Meta Ad there is no setup form to go back to, so this mints a new email
  // thread id and lets the init effect open it — against the same Foundation, which
  // is the point: a new campaign, not a new project.
  useNewThread('email', () => {
    abortRef.current?.abort();
    const fresh = newTaskId();
    // Claimed so the init effect leaves this thread alone: a new campaign is opened
    // by the setup step below, once the user has said where its brand context comes
    // from, rather than silently against this project's Foundation.
    initedThreadRef.current = fresh;
    setOpenThreadId(fresh);
    setPhase('setup');
    setPickedBlueprintId('');
    setPdfFile(null);
    setMessages([]);
    setGapQuestions([]);
    setLatestPlan(null);
    setLatestContent(null);
    setLatestHtml(null);
    setCampaignImages(NO_IMAGES);
    setCampaignFiles([]);
    setStreamingText(null);
    setTyping(false);
    setTurnError(null);
    setDraftingAgent(null);
    setInitError(null);
    setBlueprintMissing(false);
    setActiveTab('strategy');
  });

  // Open the new campaign the setup step just described. TWO ways in, and they are
  // different endpoints: a PDF carries its own brand context and skips phase-1
  // entirely, while a Foundation thread is read for the Blueprint already on it.
  async function startNewCampaign() {
    const target = openThreadId;
    if (!target) return;
    const foundationId = pickedBlueprintId || foundationThreadId || threadId;
    if (!pdfFile && !foundationId) {
      setInitError(
        'Pick a Foundation Blueprint or upload a Blueprint PDF so the campaign has brand context.',
      );
      return;
    }
    setInitLoading(true);
    setInitError(null);
    setBlueprintMissing(false);
    try {
      const res = pdfFile
        ? await initEmailAgentWithPdf({ thread_id: target, pdfFile, memory_selection: memorySelection })
        : await initEmailAgent({
            thread_id: target,
            foundation_thread_id: foundationId,
            memory_selection: memorySelection,
          });
      const intro = res?.ai_message || '';
      setMessages(intro ? [{ role: 'assistant', content: intro, time: Date.now() }] : []);
      setGapQuestions(res?.questions || []);
      setCampaignImages(asImages(res?.images));
      setPhase('ready');
      markLoaded(target);
      bumpThreads();
    } catch (e) {
      const msg = e?.message || 'Failed to start the campaign';
      setInitError(msg);
      if (msg.toLowerCase().includes('blueprint')) setBlueprintMissing(true);
      // The thread was never opened, so let the user correct and try again rather
      // than leaving the claimed ref blocking every retry.
      initedThreadRef.current = null;
    } finally {
      setInitLoading(false);
    }
  }

  // Init when the user actually enters this view (isActive=true).
  // We can't init on mount: this screen is rendered (hidden) the moment
  // the chat stage starts, BEFORE phase-1 has drafted brand_bible /
  // buyer_personas. Firing /email-agent/init then would 400 with
  // BrandContextMissing and the stale error would stick because the
  // initedThreadRef guard prevents retries.
  //
  // Use the foundations-side `threadId` (= initResult.thread_id) — NOT
  // the override-aware `effectiveThreadId` — because the email-init
  // endpoint looks up phase-1 deliverables at `phase_1::<thread_id>`,
  // which were written under the same `initResult.thread_id` that
  // ChatScreen uses.
  useEffect(() => {
    if (!isActive) return;
    // THE THREAD ON SCREEN, not the prop. They are the same until either the sidebar
    // reopens a past campaign or + New mints a fresh one, and both of those have to
    // init (or deliberately not init) the thread the user is actually looking at.
    // Keying this on the prop meant a new thread could never be opened: the prop had
    // not changed, so nothing fired.
    const target = openThreadId;
    if (!target) return;
    // Already handled — either inited here, or filled in by a reopen, which claims
    // this ref precisely so that init does not then run over it.
    if (initedThreadRef.current === target) return;
    // The app restored this session after a reload, so the read is the source of
    // truth about whether THAT thread exists. Wait for it, and init only if it comes
    // back a 404 — someone can be restored into the Foundations view having never
    // opened the email agent, and that thread genuinely does need creating. Initing
    // without waiting would add a second opening message to a thread that has one.
    //
    // It applies only to the restored thread itself: a freshly minted id is not the
    // thread the app restored, so it must not sit behind this wait forever.
    if (existingThread && target === threadId && !resumeNotFound) return;
    initedThreadRef.current = target;

    // PDF flow: /email-agent/init_with_pdf has already run upstream and
    // its response is handed to us via `preInitedResult`. Skip the
    // /init API call entirely — calling it would 400 because there's
    // no phase-1 checkpoint to read brand context from.
    if (preInitedResult) {
      const intro = preInitedResult.ai_message || '';
      if (intro) {
        setMessages([{ role: 'assistant', content: intro, time: Date.now() }]);
      }
      setGapQuestions(preInitedResult.questions || []);
      setCampaignImages(asImages(preInitedResult.images));
      return;
    }

    const thisThread = threadId;
    const stillCurrent = () => initedThreadRef.current === thisThread;
    setInitLoading(true);
    setInitError(null);
    setBlueprintMissing(false);
    initEmailAgent({
      thread_id: thisThread,
      // Defaults to the same id, which is what a project session has always done —
      // the email thread and the Foundation thread share one id under two prefixes.
      // It differs only when a Blueprint was PICKED rather than built in session.
      foundation_thread_id: foundationThreadId || thisThread,
    })
      .then((res) => {
        if (!stillCurrent()) return;
        const intro = res?.ai_message || '';
        if (intro) {
          setMessages([{ role: 'assistant', content: intro, time: Date.now() }]);
        }
        setGapQuestions(res?.questions || []);
        setCampaignImages(asImages(res?.images));
        // The thread is live from here, so the sidebar can list it and a refresh
        // can find it again.
        markLoaded(thisThread);
        bumpThreads();
      })
      .catch((e) => {
        if (!stillCurrent()) return;
        const msg = e?.message || 'Failed to start email session';
        setInitError(msg);
        if (msg.toLowerCase().includes('blueprint')) setBlueprintMissing(true);
      })
      .finally(() => {
        if (!stillCurrent()) return;
        setInitLoading(false);
      });
    // `resumeNotFound` is a dependency because it is what RELEASES the wait above:
    // the effect runs once and returns while the read is in flight, then runs again
    // when that read says there is no thread here, and only then inits.
  }, [threadId, isActive, preInitedResult, existingThread, resumeNotFound, openThreadId]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: 'smooth',
    });
  }, [messages, gapQuestions, streamingText, typing]);

  async function runStream({ user_message, gap_answers, attachment_urls }) {
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setTurnError(null);
    setTyping(true);
    // null (not '') so the loader's `streamingText === null` gate is true
    // until the first ai_message_token lands. Empty-string would render an
    // empty assistant bubble AND hide the loader.
    setStreamingText(null);
    setDraftingAgent(null);

    const webhook_request = buildWebhookRequest({
      task_id: taskId,
      event_type: 'workflow.email_agent',
      data: { thread_id: openThreadId },
    });

    // Subscribe to webhook events for live incremental updates (plan
    // sub-parts, content edits, design HTML) that arrive BEFORE the
    // SSE `done` frame. The `done` frame is still authoritative — it
    // overwrites anything the webhooks set — but the webhooks let the
    // UI update tabs progressively as the backend commits each piece.
    let webhookSub = null;
    if (webhook_request) {
      webhookSub = subscribeProgress(taskId, (whEvt) => {
        if (whEvt.status !== 'success' || !whEvt.data) return;
        const { stage, data } = whEvt;
        if (whEvt.success_message) pushToast(whEvt.success_message, toastGroup(stage, data));

        // --- Whole plan: sent after every plan write (a new plan or an edit).
        // Replaces what is shown, so steps a rewrite or an edit removed go too —
        // from the plan, and from the copy and the design.
        if (stage === 'email.plan') {
          if (data.email_plan) {
            setLatestPlan(data.email_plan);
            setLatestContent((prev) => keepPlannedSteps(prev, data.email_plan));
            setLatestHtml((prev) => keepPlannedSteps(prev, data.email_plan));
          }
          setActiveTab('strategy');

        // --- Plan granular webhooks ---
        } else if (stage === 'email.plan.metadata') {
          // MERGE the overview into the plan rather than replacing its parts: the
          // overview carries no steps and no notes, and a plan EDIT sends it after
          // the steps are already on screen — replacing would wipe them.
          setLatestPlan((prev) => {
            const base = prev || {};
            const next = { ...base, ...data };
            if (data.single_email_plan) {
              next.single_email_plan = { ...(base.single_email_plan || {}), ...data.single_email_plan };
            }
            if (data.sequence_email_plan) {
              next.sequence_email_plan = { ...(base.sequence_email_plan || {}), ...data.sequence_email_plan };
            }
            return next;
          });
          setActiveTab('strategy');
        } else if (stage === 'email.segmentation_strategy') {
          setLatestPlan((prev) => ({ ...(prev || {}), segmentation_strategy: data.segmentation_strategy }));
        } else if (stage === 'email.warnings') {
          setLatestPlan((prev) => ({ ...(prev || {}), warnings: data.warnings || [] }));
        } else if (stage === 'email.plan.content_direction') {
          setLatestPlan((prev) => {
            if (!prev) return prev;
            if (data.step_number != null) {
              const seqPlan = prev.sequence_email_plan || { steps: [] };
              const existing = seqPlan.steps || [];
              const found = existing.some((s) => s.step_number === data.step_number);
              const steps = found
                ? existing.map((s) => s.step_number === data.step_number ? { ...s, content_direction: data.content_direction } : s)
                : [...existing, { step_number: data.step_number, content_direction: data.content_direction }];
              return { ...prev, sequence_email_plan: { ...seqPlan, steps: sortSteps(steps) } };
            }
            const sp = prev.single_email_plan || {};
            return { ...prev, single_email_plan: { ...sp, content_direction: data.content_direction } };
          });
        } else if (stage === 'email.plan.design_direction') {
          setLatestPlan((prev) => {
            if (!prev) return prev;
            if (data.step_number != null) {
              const seqPlan = prev.sequence_email_plan || { steps: [] };
              const existing = seqPlan.steps || [];
              const found = existing.some((s) => s.step_number === data.step_number);
              const steps = found
                ? existing.map((s) => s.step_number === data.step_number ? { ...s, design_direction: data.design_direction } : s)
                : [...existing, { step_number: data.step_number, design_direction: data.design_direction }];
              return { ...prev, sequence_email_plan: { ...seqPlan, steps: sortSteps(steps) } };
            }
            const sp = prev.single_email_plan || {};
            return { ...prev, single_email_plan: { ...sp, design_direction: data.design_direction } };
          });
        } else if (stage === 'email.plan.step.metadata') {
          setLatestPlan((prev) => {
            const seqPlan = (prev || {}).sequence_email_plan || { steps: [] };
            const existing = seqPlan.steps || [];
            const idx = existing.findIndex((s) => s.step_number === data.step_number);
            const entry = { ...(idx >= 0 ? existing[idx] : {}), ...data };
            const steps = idx >= 0
              ? existing.map((s, i) => (i === idx ? entry : s))
              : [...existing, entry];
            return { ...prev, sequence_email_plan: { ...seqPlan, steps: sortSteps(steps) } };
          });
          setActiveTab('strategy');
        } else if (stage === 'email.plan.step') {
          setLatestPlan((prev) => {
            const seqPlan = (prev || {}).sequence_email_plan || { steps: [] };
            const existing = seqPlan.steps || [];
            const idx = existing.findIndex((s) => s.step_number === data.step_number);
            const steps = idx >= 0
              ? existing.map((s, i) => (i === idx ? { ...s, ...data } : s))
              : [...existing, data];
            return { ...prev, sequence_email_plan: { ...seqPlan, steps: sortSteps(steps) } };
          });

        // --- Content webhooks (streaming + edits) ---
        } else if (
          stage === 'email.subject_lines' ||
          stage === 'email.body' ||
          stage === 'email.ctas' ||
          stage === 'email.subject_line_ab_test' ||
          stage === 'email.cta_ab_tests' ||
          stage === 'email.placeholders'
        ) {
          setLatestContent((prev) => {
            const field =
              stage === 'email.subject_lines' ? 'subject_lines'
              : stage === 'email.body' ? 'body'
              : stage === 'email.ctas' ? 'ctas'
              : stage === 'email.subject_line_ab_test' ? 'subject_line_ab_test'
              : stage === 'email.cta_ab_tests' ? 'cta_ab_tests'
              : 'placeholders';
            const value = data[field];
            if (value === undefined) return prev;

            if (data.step_number != null) {
              const base = prev || { kind: 'sequence', single: null, sequence: [] };
              const seq = base.sequence || [];
              const idx = seq.findIndex((s) => s.step_number === data.step_number);
              const updatedSeq = idx >= 0
                ? seq.map((s, i) => (i === idx ? { ...s, [field]: value } : s))
                : [...seq, { step_number: data.step_number, [field]: value }];
              return { ...base, sequence: sortSteps(updatedSeq) };
            }
            const base = prev || { kind: 'single', single: {}, sequence: null };
            return { ...base, single: { ...(base.single || {}), [field]: value } };
          });
          setActiveTab('content');

        // --- Design HTML webhook ---
        } else if (stage === 'email.html') {
          setLatestHtml(data);
          setActiveTab('design');
        }
      });
    }

    let assistantText = '';
    let firedContent = false;
    let firedDesign = false;
    let firedPlan = false;
    const priorPlanKey = latestPlan ? JSON.stringify(latestPlan) : null;
    try {
      for await (const evt of streamEmailAgent({
        // The thread ACTUALLY on screen, which is the reopened one after a reopen.
        thread_id: openThreadId,
        user_message,
        gap_answers,
        attachment_urls,
        webhook_request,
        signal: controller.signal,
      })) {
        if (evt.type === 'ai_message_token') {
          assistantText += evt.content || '';
          setStreamingText(assistantText);
        } else if (
          evt.type === 'email_plan_drafting' ||
          evt.type === 'email_content_drafting' ||
          evt.type === 'email_design_drafting'
        ) {
          const name = evt.name || {
            email_plan_drafting: 'email_planner',
            email_content_drafting: 'email_content',
            email_design_drafting: 'email_design',
          }[evt.type];
          if (name === 'email_content') firedContent = true;
          if (name === 'email_design') firedDesign = true;
          setDraftingAgent((cur) => (cur === name ? cur : name));
        } else if (evt.type === 'done') {
          if (assistantText) {
            const text = assistantText;
            setMessages((prev) => [
              ...prev,
              { role: 'assistant', content: text, time: Date.now() },
            ]);
          }
          if (evt.email_plan) {
            const newPlanKey = JSON.stringify(evt.email_plan);
            if (newPlanKey !== priorPlanKey) firedPlan = true;
            setLatestPlan(evt.email_plan);
          } else if (priorPlanKey === null) {
            // No plan before this turn and none saved by it: whatever the plan
            // webhooks drew (a first plan that failed midway, sent back blank) goes.
            setLatestPlan(null);
          }
          if (evt.content) {
            setLatestContent(evt.content);
          }
          if (evt.html) {
            setLatestHtml(evt.html);
          }
          // Only what THIS turn attached arrives here — appended to what is shown.
          if (evt.images) {
            const added = asImages(evt.images);
            setCampaignImages((prev) => ({
              homepage: mergeByKey(prev.homepage, added.homepage, 'image_url'),
              attachment: mergeByKey(prev.attachment, added.attachment, 'image_url'),
              generated: mergeByKey(prev.generated, added.generated, 'image_url'),
              webpage: mergeByKey(prev.webpage, added.webpage, 'image_url'),
            }));
          }
          if (evt.files?.length) {
            setCampaignFiles((prev) => mergeByKey(prev, evt.files, 'attachment_id'));
          }
          if (firedDesign) {
            setActiveTab('design');
          } else if (firedContent) {
            setActiveTab('content');
          } else if (firedPlan) {
            setActiveTab('strategy');
          }
          // This thread has moved to the top of the list and may have gained a
          // title it did not have when the sidebar last fetched.
          bumpThreads();
        } else if (evt.type === 'error') {
          const m = evt.message || 'Error';
          setTurnError(m);
          if (m.toLowerCase().includes('blueprint')) setBlueprintMissing(true);
        }
      }
    } catch (e) {
      if (e?.name !== 'AbortError') setTurnError(e?.message || 'Stream failed');
    } finally {
      setTyping(false);
      setStreamingText(null);
      setDraftingAgent(null);
      abortRef.current = null;
      webhookSub?.close();
    }
  }

  function handleSendText(text, attachments) {
    setMessages((prev) => [
      ...prev,
      { role: 'user', content: text, attachments, time: Date.now() },
    ]);
    // A file-only turn sends no `user_message` at all; the backend builds it from the files.
    runStream({ user_message: text || undefined, attachment_urls: attachments });
  }

  function handleSubmitGapAnswers(answers) {
    const summary = gapQuestions
      .map((q, i) => {
        const picks = answers[i] || [];
        if (picks.length === 0) return `Question: ${q.question}\nAnswers: _(skipped)_`;
        return `Question: ${q.question}\nAnswers: ${picks.join(', ')}`;
      })
      .join('\n\n');
    setMessages((prev) => [...prev, { role: 'user', content: summary, time: Date.now() }]);
    setGapQuestions([]);
    runStream({ gap_answers: answers });
  }

  const busy = typing || streamingText !== null;

  return (
    <div className="h-screen flex bg-cream-100 dark:bg-slate-950">
      <Sidebar
        projectName={projectName}
        foundationPercent={100}
        activeView="email_agent"
        onSelectView={onSelectView}
        onNewProject={onNewProject}
        hideFoundation={hideFoundation}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <BuilderHeader
          onBack={onBack}
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          hasPlan={!!latestPlan}
          hasContent={!!(latestContent?.single || latestContent?.sequence)}
          hasHtml={hasAnyHtml(latestHtml?.kind, latestHtml?.single, latestHtml?.sequence)}
        />

        {phase === 'setup' ? (
          // A NEW campaign has to be told where its brand context comes from, and
          // there are exactly two answers: a Blueprint that already exists on a
          // Foundation thread, or an uploaded PDF. The builder had no setup step at
          // all before — it inited silently against the project's own Foundation —
          // so a second campaign could never be pointed anywhere else.
          <NewCampaignSetup
            pickedBlueprintId={pickedBlueprintId}
            setPickedBlueprintId={setPickedBlueprintId}
            pdfFile={pdfFile}
            setPdfFile={setPdfFile}
            projectFoundationId={foundationThreadId || threadId}
            loading={initLoading}
            error={initError}
            onStart={startNewCampaign}
            onMemoryChange={setMemorySelection}
          />
        ) : (
        <div className="flex-1 flex min-h-0">
          <div
            className="flex flex-col bg-white dark:bg-slate-900 min-w-0"
            style={{ width: chatW }}
          >
            <ChatHeader />
            <div
              ref={scrollRef}
              className="flex-1 overflow-y-auto thin-scroll px-5 py-5"
            >
              <div className="flex flex-col gap-4">
                {(initLoading || resumeLoading) && (
                  <InitSkeleton />
                )}

                {resumeError && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-3 text-[12.5px] text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300">
                    {resumeError}
                  </div>
                )}

                {initError && (
                  <div className="text-[12.5px] text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-lg px-3 py-3 flex items-start justify-between gap-3">
                    <div>{initError}</div>
                    {blueprintMissing && onGoToFoundations && (
                      <button
                        type="button"
                        onClick={onGoToFoundations}
                        className="text-[12px] font-medium px-3 py-1 rounded-md bg-red-600 text-white hover:bg-red-700 transition shrink-0"
                      >
                        Complete Blueprint
                      </button>
                    )}
                  </div>
                )}

                {messages.map((m, i) => (
                  <ChatMessageItem key={i} message={m} />
                ))}

                {gapQuestions.length > 0 && !busy && (
                  <GapQuestions
                    questions={gapQuestions}
                    disabled={busy}
                    onSubmit={handleSubmitGapAnswers}
                  />
                )}

                {streamingText !== null && (
                  <ChatMessageItem
                    message={{ role: 'assistant', content: streamingText, time: null }}
                    streaming
                  />
                )}
                {typing && !draftingAgent && (
                  <DraftingPill name="cmo_agent" />
                )}

                {draftingAgent && (
                  <DraftingPill name={draftingAgent} />
                )}
              </div>
            </div>

            {turnError && (
              <div className="mx-5 mb-3 text-[12px] text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-lg px-3 py-2">
                {turnError}
              </div>
            )}

            <Composer
              disabled={busy || initLoading || !!initError}
              onSend={handleSendText}
              placeholder="Tell the email agent what to build…"
              attachHint="an image can be used in the email; any other file, like a brief, is read for context"
              insert={mention}
              allowFilesOnly
            />
          </div>

          <div
            className="builder-splitter"
            onMouseDown={onSplitDown}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize chat panel"
          />

          <div className="flex-1 flex flex-col min-w-0 bg-parchment dark:bg-slate-950">
            <CanvasTabs
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              hasPlan={!!latestPlan}
              hasContent={!!(latestContent?.single || latestContent?.sequence)}
              hasHtml={hasAnyHtml(latestHtml?.kind, latestHtml?.single, latestHtml?.sequence)}
              hasImages={
                campaignImages.homepage.length +
                  campaignImages.attachment.length +
                  campaignImages.generated.length +
                  campaignImages.webpage.length +
                  campaignFiles.length >
                0
              }
            />

            <div className="flex-1 overflow-y-auto thin-scroll">
              {activeTab === 'strategy' && (
                <StrategyCanvas plan={latestPlan} />
              )}
              {activeTab === 'content' && (
                <ContentCanvas
                  kind={latestContent?.kind}
                  single={latestContent?.single}
                  sequence={latestContent?.sequence}
                  plan={latestPlan}
                />
              )}
              {activeTab === 'design' && (
                <DesignCanvas
                  kind={latestHtml?.kind}
                  single={latestHtml?.single}
                  sequence={latestHtml?.sequence}
                />
              )}
              {activeTab === 'images' && (
                <ImagesCanvas
                  images={campaignImages}
                  files={campaignFiles}
                  onMention={mentionInMessage}
                />
              )}
            </div>

            {overrideThreadId !== undefined && (
              <div className="border-t border-botanical-line dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-3">
                <ThreadOverridePanel
                  value={overrideThreadId}
                  onChange={setOverrideThreadId}
                  defaultThreadId={threadId}
                  effectiveThreadId={effectiveThreadId}
                />
              </div>
            )}
          </div>
        </div>
        )}
      </div>

      {webhookToasts.length > 0 && (
        <div className="fixed bottom-5 right-5 z-50 flex flex-col gap-2 pointer-events-none">
          {webhookToasts.map((t) => (
            <div
              key={t.id}
              className="pointer-events-auto bg-white dark:bg-slate-800 border border-ink-200 dark:border-slate-700 shadow-lg rounded-lg px-4 py-2.5 text-[12.5px] text-ink-700 dark:text-slate-200 animate-[fadeInUp_0.25s_ease-out]"
            >
              {t.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// =============================================================
// Layout pieces
// =============================================================

function BuilderHeader({ onBack, activeTab }) {
  return (
    <header className="h-14 px-6 flex items-center gap-3 border-b border-botanical-line dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-[13px] text-botanical-text2 dark:text-slate-400 hover:text-forest-900 dark:hover:text-slate-100 transition"
        >
          <IconArrowLeft width={14} height={14} /> Agents
        </button>
      )}
      {onBack && <div className="h-7 w-px bg-botanical-line dark:bg-slate-700" />}
      <div className="h-9 w-9 rounded-xl bg-moss-100 dark:bg-moss-500/15 grid place-items-center text-moss-700 dark:text-moss-400">
        <IconMail width={18} height={18} />
      </div>
      <div className="leading-tight">
        <div className="font-display text-[18px] font-semibold text-forest-900 dark:text-slate-100">
          Email Agent
        </div>
        <div className="text-[11.5px] text-botanical-text3 dark:text-slate-400">
          Brief → plan → copy → designed email · all in one thread
        </div>
      </div>
      <div className="ml-auto text-[11px] tracking-wider uppercase font-semibold text-botanical-text3 dark:text-slate-500">
        {TABS.find((t) => t.id === activeTab)?.hint}
      </div>
    </header>
  );
}

function ChatHeader() {
  return (
    <div className="h-12 px-5 flex items-center gap-2.5 border-b border-botanical-line dark:border-slate-800 shrink-0">
      <div className="h-7 w-7 rounded-full bg-moss-600 text-white grid place-items-center text-[12px] font-semibold">
        AI
      </div>
      <div className="leading-tight">
        <div className="text-[13.5px] font-semibold text-forest-900 dark:text-slate-100">
          Email Agent
        </div>
        <div className="text-[11px] text-botanical-text3 dark:text-slate-400 flex items-center gap-1.5">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-moss-500" />
          Connected to your blueprint
        </div>
      </div>
    </div>
  );
}

function CanvasTabs({ activeTab, setActiveTab, hasPlan, hasContent, hasHtml, hasImages }) {
  const availability = {
    strategy: hasPlan,
    content: hasContent,
    design: hasHtml,
    images: hasImages,
  };
  return (
    <div className="h-12 px-3 flex items-center gap-1 border-b border-botanical-line dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
      {TABS.map((t) => {
        const Icon = t.icon;
        const isActive = activeTab === t.id;
        const ready = availability[t.id];
        return (
          <button
            key={t.id}
            type="button"
            onClick={() => setActiveTab(t.id)}
            className={[
              'inline-flex items-center gap-2 px-3 py-1.5 rounded-md text-[12.5px] transition',
              isActive
                ? 'bg-moss-100 dark:bg-moss-500/15 text-moss-700 dark:text-moss-400 font-semibold'
                : 'text-botanical-text2 dark:text-slate-400 hover:bg-cream-100 dark:hover:bg-slate-800',
            ].join(' ')}
          >
            <Icon width={14} height={14} />
            <span>{t.label}</span>
            {ready && (
              <span
                className={[
                  'h-1.5 w-1.5 rounded-full',
                  isActive ? 'bg-moss-500' : 'bg-moss-400',
                ].join(' ')}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

const DRAFTING_LABELS = {
  cmo_agent: 'Thinking',
  email_planner: 'Planning email',
  email_content: 'Writing copy',
  email_design: 'Designing email',
};

function DraftingPill({ name }) {
  const label = DRAFTING_LABELS[name] || 'Drafting';
  return (
    <div className="flex gap-3 max-w-[600px] animate-pulse">
      <div className="h-7 w-7 rounded-full bg-moss-100 dark:bg-moss-500/20 grid place-items-center shrink-0 mt-0.5 text-moss-600 dark:text-moss-400">
        <IconSparkle width={14} height={14} />
      </div>
      <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border border-moss-300 dark:border-moss-500/40 bg-moss-50 dark:bg-moss-500/10 text-[12.5px] text-moss-700 dark:text-moss-300">
        <span
          className="h-3 w-3 rounded-full border-2 border-moss-300 dark:border-moss-500/40 border-t-moss-600 dark:border-t-moss-400 animate-spin"
          role="status"
          aria-label="Loading"
        />
        {label}…
      </div>
    </div>
  );
}

// Where a NEW campaign gets its brand context. Two ways in, shown side by side
// rather than one behind the other, because they are alternatives and neither is the
// fallback: a Blueprint that already exists on a Foundation thread (picked from the
// list, or any thread id typed in), or an uploaded Blueprint PDF.
function NewCampaignSetup({
  pickedBlueprintId,
  setPickedBlueprintId,
  pdfFile,
  setPdfFile,
  projectFoundationId,
  loading,
  error,
  onStart,
  onMemoryChange,
}) {
  // What this campaign will actually run on, said plainly — with nothing picked it
  // falls back to the project's own Foundation, and a user should not have to infer
  // that from an empty form.
  const usingProjectDefault = !pdfFile && !pickedBlueprintId && projectFoundationId;

  return (
    <div className="flex-1 overflow-y-auto thin-scroll bg-cream-100 dark:bg-slate-950">
      <div className="mx-auto max-w-[680px] px-6 py-10">
        <h2 className="text-[24px] font-semibold text-ink-900 dark:text-slate-100">
          Start a new campaign
        </h2>
        <p className="mt-2 text-[13.5px] leading-relaxed text-ink-500 dark:text-slate-400">
          Tell the agent which brand this campaign is for. It reads the brand bible
          and buyer personas from whichever you choose.
        </p>

        <div className="mt-6 rounded-xl border border-ink-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h3 className="text-[14px] font-semibold text-ink-900 dark:text-slate-100">
            Use a Foundation Blueprint
          </h3>
          <BlueprintPicker
            className="mt-3"
            selectedId={pickedBlueprintId}
            onPick={(id) => {
              setPickedBlueprintId(id);
              if (id) setPdfFile(null);
            }}
          />
        </div>

        <div className="my-4 flex items-center gap-3 text-[11px] uppercase tracking-wider text-ink-400 dark:text-slate-500">
          <span className="h-px flex-1 bg-ink-200 dark:bg-slate-700" />
          or
          <span className="h-px flex-1 bg-ink-200 dark:bg-slate-700" />
        </div>

        <div className="rounded-xl border border-ink-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h3 className="text-[14px] font-semibold text-ink-900 dark:text-slate-100">
            Upload a Blueprint PDF
          </h3>
          <p className="mt-1 text-[12px] text-ink-500 dark:text-slate-400">
            Must contain the headings <span className="font-mono">Brand Bible</span>{' '}
            and <span className="font-mono">Buyer Personas</span>.
          </p>
          <input
            type="file"
            accept="application/pdf,.pdf"
            onChange={(e) => {
              const file = e.target.files?.[0] || null;
              setPdfFile(file);
              if (file) setPickedBlueprintId('');
            }}
            className="mt-3 w-full text-[12.5px] text-ink-700 file:mr-3 file:cursor-pointer file:rounded-lg file:border-0 file:bg-moss-600 file:px-3 file:py-1.5 file:text-[12.5px] file:text-white hover:file:bg-moss-700 dark:text-slate-200"
          />
          {pdfFile && (
            <p className="mt-2 truncate text-[11.5px] text-ink-500 dark:text-slate-400">
              {pdfFile.name}
            </p>
          )}
        </div>

        {usingProjectDefault && (
          <p className="mt-4 text-[12px] text-ink-500 dark:text-slate-400">
            Nothing picked — this campaign will use the current project&apos;s
            Blueprint.
          </p>
        )}

        <MemoryPicker className="mt-4" onChange={onMemoryChange} />

        {error && (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-[12.5px] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
            {error}
          </div>
        )}

        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={onStart}
            disabled={loading}
            className="rounded-lg bg-brand-500 px-4 py-2.5 text-[13px] font-medium text-white transition hover:bg-brand-600 disabled:cursor-wait disabled:opacity-60"
          >
            {loading ? 'Starting…' : 'Start campaign →'}
          </button>
        </div>
      </div>
    </div>
  );
}

function InitSkeleton() {
  return (
    <div className="flex gap-3 max-w-[600px]">
      <div className="h-7 w-7 rounded-full bg-moss-100 dark:bg-moss-500/20 grid place-items-center shrink-0 mt-0.5 text-moss-600 dark:text-moss-400">
        <IconSparkle width={14} height={14} />
      </div>
      <div className="flex-1 bg-white dark:bg-slate-800/60 border border-botanical-line dark:border-slate-700 rounded-2xl rounded-tl-sm p-4 shadow-card">
        <div className="text-[12px] text-botanical-text3 dark:text-slate-500 mb-2 uppercase tracking-wider font-semibold">
          Loading
        </div>
        <div className="space-y-2">
          <div className="h-3 bg-cream-200 dark:bg-slate-700 rounded animate-pulse w-3/4" />
          <div className="h-3 bg-cream-200 dark:bg-slate-700 rounded animate-pulse w-5/6" />
          <div className="h-3 bg-cream-200 dark:bg-slate-700 rounded animate-pulse w-2/3" />
        </div>
        <div className="mt-3 text-[12px] text-botanical-text3 dark:text-slate-500">
          Pulling your blueprint and drafting campaign-brief questions…
        </div>
      </div>
    </div>
  );
}

// =============================================================
// Strategy tab — render the email_plan
// =============================================================

function StrategyCanvas({ plan }) {
  if (!plan) {
    return (
      <CanvasEmpty
        icon={<IconCompass width={20} height={20} />}
        title="No campaign plan yet"
        body="Once the agent has enough to brief, the plan from the CMO will appear here — objective, segmentation, per-email concept, and design direction."
      />
    );
  }

  const isSequence = plan.is_sequence;
  const single = plan.single_email_plan;
  const seq = plan.sequence_email_plan;
  const segmentation = plan.segmentation_strategy || '';
  const warnings = plan.warnings || [];

  return (
    <div className="p-6 md:p-8 max-w-[820px] mx-auto">
      <div className="flex items-center gap-2 mb-3 text-[11px] tracking-wider uppercase font-semibold text-moss-700 dark:text-moss-400">
        <IconCompass width={14} height={14} /> Campaign brief
      </div>
      <h1 className="font-display text-[32px] md:text-[36px] font-semibold text-forest-900 dark:text-slate-100 leading-tight tracking-tight">
        {isSequence ? (seq?.sequence_type || 'Email sequence') : (plan.email_type || 'Email campaign')}
      </h1>
      <p className="mt-2 text-[14px] text-botanical-text2 dark:text-slate-300 leading-relaxed">
        {isSequence
          ? (seq?.objective || 'Multi-step email plan.')
          : (single?.objective || 'Single-send plan.')}
      </p>

      <div className="mt-4 flex flex-wrap gap-2">
        <Pill tone="moss">{plan.email_type || 'email'}</Pill>
        <Pill tone="clay">{isSequence ? `${seq?.total_emails || (seq?.steps?.length || 0)}-step sequence` : 'Single send'}</Pill>
        {isSequence && seq?.total_duration && <Pill>{seq.total_duration}</Pill>}
      </div>

      {segmentation && (
        <SectionCard label="Segmentation strategy" icon="users">
          <Markdown>{segmentation}</Markdown>
        </SectionCard>
      )}

      {warnings.length > 0 && (
        <SectionCard label="Warnings & guardrails" icon="alert">
          <div className="flex flex-col gap-2">
            {warnings.map((w, i) => (
              <WarningRow key={i} warning={w} />
            ))}
          </div>
        </SectionCard>
      )}

      {!isSequence && single && (
        <EmailBlock
          eyebrow="Email"
          title={single.campaign_concept || 'Concept'}
          objective={single.objective}
          contentDirection={single.content_direction}
          designDirection={single.design_direction}
        />
      )}

      {isSequence && seq && (
        <>
          {seq.exit_criteria && (
            <SectionCard label="Exit criteria" icon="exit">
              <Markdown>{seq.exit_criteria}</Markdown>
            </SectionCard>
          )}
          <div className="mt-6 flex flex-col gap-4">
            {(seq.steps || []).map((step, i) => (
              <EmailBlock
                key={i}
                eyebrow={`Step ${step.step_number || i + 1} · ${step.step_email_type || 'email'}`}
                title={step.campaign_concept || `Step ${step.step_number || i + 1}`}
                objective={step.step_objective}
                trigger={step.trigger}
                delay={step.delay_from_previous}
                branch={step.branch_logic}
                contentDirection={step.content_direction}
                designDirection={step.design_direction}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function EmailBlock({ eyebrow, title, objective, trigger, delay, branch, contentDirection, designDirection }) {
  return (
    <div className="mt-5 rounded-2xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 shadow-card overflow-hidden">
      <div className="px-5 pt-4 pb-3 border-b border-botanical-soft dark:border-slate-800">
        <div className="text-[11px] tracking-wider uppercase font-semibold text-moss-700 dark:text-moss-400">
          {eyebrow}
        </div>
        <div className="mt-1 font-display text-[20px] font-semibold text-forest-900 dark:text-slate-100 leading-tight">
          {title}
        </div>
        {objective && (
          <div className="mt-1.5 text-[13px] text-botanical-text2 dark:text-slate-300">
            {objective}
          </div>
        )}
      </div>

      {(trigger || delay || branch) && (
        <div className="px-5 py-3 flex flex-wrap gap-x-6 gap-y-2 text-[12px] text-botanical-text2 dark:text-slate-400 bg-cream-100 dark:bg-slate-800/50 border-b border-botanical-soft dark:border-slate-800">
          {trigger && <Meta label="Trigger" value={trigger} />}
          {delay && <Meta label="Delay" value={delay} />}
          {branch && <Meta label="Branch logic" value={branch} />}
        </div>
      )}

      {contentDirection && (
        <SubSection title="Content direction">
          <DirectionList direction={contentDirection} />
        </SubSection>
      )}

      {designDirection && (
        <SubSection title="Design direction">
          <Markdown>{designDirection}</Markdown>
        </SubSection>
      )}
    </div>
  );
}

function DirectionList({ direction }) {
  const items = [
    { label: 'Subject + preview', value: direction.subject_and_preview_instructions },
    { label: 'Body', value: direction.body_instructions },
    { label: 'CTAs', value: direction.cta_instructions },
    { label: 'A/B tests', value: direction.ab_test_instructions },
  ].filter((it) => it.value);

  if (items.length === 0) {
    return <div className="text-[12.5px] text-botanical-text3 italic">No direction provided.</div>;
  }

  return (
    <div className="flex flex-col gap-3">
      {items.map((it) => (
        <div key={it.label} className="grid grid-cols-[140px_1fr] gap-3 items-start">
          <div className="text-[11px] tracking-wider uppercase font-semibold text-botanical-text3 dark:text-slate-500 pt-0.5">
            {it.label}
          </div>
          <div className="text-[13px] text-forest-700 dark:text-slate-200 leading-relaxed">
            <Markdown>{it.value}</Markdown>
          </div>
        </div>
      ))}
    </div>
  );
}

function SubSection({ title, children }) {
  return (
    <div className="px-5 py-4 border-b border-botanical-soft dark:border-slate-800 last:border-b-0">
      <div className="text-[11px] tracking-wider uppercase font-semibold text-botanical-text3 dark:text-slate-500 mb-2">
        {title}
      </div>
      {children}
    </div>
  );
}

function SectionCard({ label, children }) {
  return (
    <div className="mt-5 rounded-2xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 shadow-card">
      <div className="px-5 pt-4 pb-2 text-[11px] tracking-wider uppercase font-semibold text-moss-700 dark:text-moss-400">
        {label}
      </div>
      <div className="px-5 pb-4 text-[13px] text-botanical-text2 dark:text-slate-300 leading-relaxed">
        {children}
      </div>
    </div>
  );
}

function WarningRow({ warning }) {
  // Defensive: warnings should arrive from the backend as objects
  // ({type, severity, warning_message}) via `EmailPlan.model_dump()`, but
  // accept JSON-encoded strings too in case some path stringifies them.
  let w = warning;
  if (typeof w === 'string') {
    const trimmed = w.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        w = JSON.parse(trimmed);
      } catch {
        w = { warning_message: trimmed };
      }
    } else {
      w = { warning_message: trimmed };
    }
  }
  if (!w || typeof w !== 'object') return null;

  const severity = (w.severity || w.level || 'info').toLowerCase();
  const category = w.type || w.category || '';
  const message = w.warning_message || w.message || w.detail || '';
  const tone = severity === 'high' || severity === 'critical' || severity === 'error' || severity === 'blocking'
    ? 'bg-clay-100 text-clay-700 border-clay-300'
    : severity === 'medium' || severity === 'warning' || severity === 'required'
    ? 'bg-amber-50 text-amber-700 border-amber-200'
    : 'bg-moss-100 text-moss-700 border-moss-200';

  if (!category && !message) return null;

  return (
    <div className={`rounded-lg border px-3 py-2 ${tone} dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200`}>
      <div className="flex items-center gap-2 mb-0.5">
        {category && (
          <span className="text-[10.5px] tracking-wider uppercase font-semibold opacity-80">
            {category.replace(/_/g, ' ')}
          </span>
        )}
        {severity && severity !== 'info' && (
          <span className="text-[10px] tracking-wider uppercase font-semibold opacity-60">
            · {severity}
          </span>
        )}
      </div>
      {message && (
        <div className="text-[12.5px] leading-snug">{message}</div>
      )}
    </div>
  );
}

function Meta({ label, value }) {
  return (
    <div>
      <div className="text-[10.5px] tracking-wider uppercase font-semibold text-botanical-text3 dark:text-slate-500">
        {label}
      </div>
      <div className="text-[13px] text-forest-900 dark:text-slate-100 font-medium leading-tight mt-0.5">
        {value}
      </div>
    </div>
  );
}

function Pill({ children, tone }) {
  const cls = tone === 'moss'
    ? 'bg-moss-100 text-moss-700 border-moss-200 dark:bg-moss-500/15 dark:text-moss-400 dark:border-moss-500/30'
    : tone === 'clay'
    ? 'bg-clay-100 text-clay-700 border-clay-300 dark:bg-clay-500/15 dark:text-clay-300 dark:border-clay-500/30'
    : 'bg-cream-200 text-forest-700 border-cream-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
  return (
    <span className={`inline-flex items-center text-[11.5px] font-medium px-2.5 py-1 rounded-full border ${cls}`}>
      {children}
    </span>
  );
}

// =============================================================
// Content tab — render single / sequence
// =============================================================

function ContentCanvas({ kind, single, sequence, plan }) {
  if (!kind || (!single && !sequence)) {
    return (
      <CanvasEmpty
        icon={<IconBook width={20} height={20} />}
        title="No content yet"
        body="Subject lines, body copy, CTAs, and A/B tests will land here once the content agent runs."
      />
    );
  }

  if (kind === 'single' && single) {
    return (
      <div className="p-6 md:p-8 max-w-[820px] mx-auto">
        <div className="flex items-center gap-2 mb-3 text-[11px] tracking-wider uppercase font-semibold text-moss-700 dark:text-moss-400">
          <IconBook width={14} height={14} /> Generated content · single email
        </div>
        <h1 className="font-display text-[28px] font-semibold text-forest-900 dark:text-slate-100 leading-tight">
          {plan?.single_email_plan?.campaign_concept || 'Single email'}
        </h1>
        <SingleEmailContent email={single} />
      </div>
    );
  }

  if (kind === 'sequence' && sequence) {
    return (
      <SequenceContent
        sequence={sequence}
        plan={plan}
      />
    );
  }

  return null;
}

function SequenceContent({ sequence, plan }) {
  const flow = sequence || [];
  const [stepIdx, setStepIdx] = useState(0);
  // Clamp when the sequence length shrinks on a regen.
  const safeIdx = Math.min(stepIdx, Math.max(0, flow.length - 1));
  const activeStep = flow[safeIdx];

  const stepsPlanByNumber = Object.fromEntries(
    (plan?.sequence_email_plan?.steps || []).map((s) => [s.step_number, s])
  );
  const activePlan = activeStep ? stepsPlanByNumber[activeStep.step_number] : null;

  if (flow.length === 0) {
    return (
      <CanvasEmpty
        icon={<IconBook width={20} height={20} />}
        title="Sequence is empty"
        body="The content agent didn't return any steps."
      />
    );
  }

  return (
    <div className="p-6 md:p-8 max-w-[820px] mx-auto">
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-2 text-[11px] tracking-wider uppercase font-semibold text-moss-700 dark:text-moss-400">
          <IconBook width={14} height={14} /> Generated content · sequence
        </div>
        {flow.length > 1 && (
          <div className="inline-flex items-center gap-1 bg-white dark:bg-slate-900 border border-botanical-line dark:border-slate-700 rounded-lg p-1">
            {flow.map((step, i) => (
              <button
                key={i}
                type="button"
                onClick={() => setStepIdx(i)}
                className={[
                  'px-2.5 py-1 text-[12px] rounded-md transition',
                  safeIdx === i
                    ? 'bg-moss-600 text-white'
                    : 'text-botanical-text2 dark:text-slate-400 hover:bg-cream-100 dark:hover:bg-slate-800',
                ].join(' ')}
              >
                Step {step.step_number || i + 1}
              </button>
            ))}
          </div>
        )}
      </div>

      <h1 className="font-display text-[28px] font-semibold text-forest-900 dark:text-slate-100 leading-tight">
        {plan?.sequence_email_plan?.sequence_type || 'Email sequence'}
      </h1>

      {activeStep && (
        <div className="mt-6 rounded-2xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 shadow-card">
          <div className="px-5 pt-4 pb-3 border-b border-botanical-soft dark:border-slate-800 flex items-center gap-3">
            <div className="h-8 w-8 rounded-full bg-moss-100 dark:bg-moss-500/20 text-moss-700 dark:text-moss-400 grid place-items-center text-[12.5px] font-semibold">
              {activeStep.step_number || safeIdx + 1}
            </div>
            <div className="leading-tight">
              <div className="font-display text-[18px] font-semibold text-forest-900 dark:text-slate-100">
                {activePlan?.campaign_concept || `Step ${activeStep.step_number || safeIdx + 1}`}
              </div>
              <div className="text-[12px] text-botanical-text3 dark:text-slate-400">
                {activePlan?.step_objective || ''}
              </div>
            </div>
          </div>
          <div className="px-5 py-4">
            <SingleEmailContent email={activeStep} compact />
          </div>
        </div>
      )}
    </div>
  );
}

function SingleEmailContent({ email, compact = false }) {
  return (
    <div className={compact ? 'flex flex-col gap-5' : 'mt-5 flex flex-col gap-5'}>
      {email.subject_lines && email.subject_lines.length > 0 && (
        <Block title="Subject lines">
          <div className="flex flex-col gap-2">
            {email.subject_lines.map((s, i) => (
              <SubjectVariantRow key={i} variant={s} index={i} />
            ))}
            {email.subject_line_ab_test && (
              <AbTestNote
                label="Subject A/B test"
                hypothesis={email.subject_line_ab_test.hypothesis}
                metric={email.subject_line_ab_test.success_metric}
              />
            )}
          </div>
        </Block>
      )}

      {email.body && (
        <Block title="Body">
          <div className="rounded-xl bg-cream-100 dark:bg-slate-800/50 border border-botanical-soft dark:border-slate-700 px-4 py-3 text-[13.5px] text-forest-700 dark:text-slate-200 leading-relaxed whitespace-pre-wrap font-sans">
            {email.body}
          </div>
        </Block>
      )}

      {email.ctas && email.ctas.length > 0 && (
        <Block title="CTAs">
          <div className="flex flex-col gap-3">
            {email.ctas.map((slot, i) => (
              <CtaSlotRow
                key={i}
                slot={slot}
                test={(email.cta_ab_tests || []).find((t) => t.slot_name === slot.name)}
              />
            ))}
          </div>
        </Block>
      )}

      {email.placeholders && email.placeholders.length > 0 && (
        <Block title="Placeholders">
          <div className="flex flex-wrap gap-1.5">
            {email.placeholders.map((p, i) => (
              <code
                key={i}
                title={p.alt_text || p.name}
                className="text-[11.5px] font-mono px-2 py-0.5 rounded-md bg-cream-200 dark:bg-slate-800 text-forest-700 dark:text-slate-300 border border-cream-300 dark:border-slate-700"
              >
                {p.token || `{{${p.name}}}`}
              </code>
            ))}
          </div>
        </Block>
      )}
    </div>
  );
}

function SubjectVariantRow({ variant, index }) {
  const label = String.fromCharCode(65 + index);
  return (
    <div className="rounded-xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 flex items-start gap-3">
      <div className="h-6 w-6 rounded-md bg-moss-100 dark:bg-moss-500/20 text-moss-700 dark:text-moss-400 grid place-items-center text-[11px] font-semibold shrink-0">
        {label}
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-[13.5px] font-medium text-forest-900 dark:text-slate-100 leading-snug">
          {variant.subject}
        </div>
        {variant.preview_text && (
          <div className="text-[12px] text-botanical-text3 dark:text-slate-400 mt-0.5 truncate">
            {variant.preview_text}
          </div>
        )}
        {variant.angle && (
          <div className="mt-1.5">
            <span className="inline-flex text-[10.5px] tracking-wider uppercase font-semibold text-moss-700 dark:text-moss-400 bg-moss-100 dark:bg-moss-500/15 px-1.5 py-0.5 rounded">
              {variant.angle}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function CtaSlotRow({ slot, test }) {
  return (
    <div className="rounded-xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-3">
      <div className="flex items-center gap-2">
        <div className="text-[12px] font-semibold text-forest-900 dark:text-slate-100 font-mono">
          {slot.name}
        </div>
        {test && (
          <span className="text-[10.5px] tracking-wider uppercase font-semibold text-clay-700 bg-clay-100 px-1.5 py-0.5 rounded dark:bg-clay-500/15 dark:text-clay-300">
            A/B test
          </span>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {(slot.variants || []).map((v, i) => (
          <span
            key={i}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-moss-600 text-white text-[12px] font-medium"
            title={v.placement}
          >
            {v.text}
            {v.style && (
              <span className="text-[10px] opacity-80">· {v.style}</span>
            )}
          </span>
        ))}
      </div>
      {(slot.label_token || slot.href_token) && (
        <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] font-mono text-botanical-text3 dark:text-slate-500">
          {slot.label_token && <span>{slot.label_token}</span>}
          {slot.href_token && <span>{slot.href_token}</span>}
        </div>
      )}
      {test && (
        <AbTestNote
          label={null}
          hypothesis={test.hypothesis}
          metric={test.success_metric}
        />
      )}
    </div>
  );
}

function AbTestNote({ label, hypothesis, metric }) {
  return (
    <div className="mt-2 rounded-md bg-cream-100 dark:bg-slate-800/50 border border-botanical-soft dark:border-slate-700 px-3 py-2">
      {label && (
        <div className="text-[10.5px] tracking-wider uppercase font-semibold text-clay-700 dark:text-clay-300 mb-1">
          {label}
        </div>
      )}
      {hypothesis && (
        <div className="text-[12.5px] text-forest-700 dark:text-slate-200 leading-snug">
          <span className="font-semibold">Hypothesis: </span>{hypothesis}
        </div>
      )}
      {metric && (
        <div className="mt-1 text-[12px] text-botanical-text2 dark:text-slate-400">
          <span className="font-semibold">Success metric: </span>{metric}
        </div>
      )}
    </div>
  );
}

function Block({ title, children }) {
  return (
    <div>
      <div className="text-[11px] tracking-wider uppercase font-semibold text-botanical-text3 dark:text-slate-500 mb-2">
        {title}
      </div>
      {children}
    </div>
  );
}

// =============================================================
// Design tab — render body_html in an iframe
// =============================================================

// `single` here is the raw HTML string (or null), not an EmailOutput object —
// the done-frame's `html.single` is a string. Sequence entries still carry
// `{step_number, email_html}` so their email_html field exists per-step.
function hasAnyHtml(kind, single, sequence) {
  if (kind === 'single') return typeof single === 'string' && single.length > 0;
  if (kind === 'sequence') {
    return !!(sequence || []).some((s) => s.email_html);
  }
  return false;
}

function DesignCanvas({ kind, single, sequence }) {
  const [viewport, setViewport] = useState('desktop');
  const [stepIdx, setStepIdx] = useState(0);

  const hasHtml = hasAnyHtml(kind, single, sequence);

  const html = useMemo(() => {
    if (kind === 'single') return single || '';
    if (kind === 'sequence') {
      const flow = sequence || [];
      return flow[stepIdx]?.email_html || '';
    }
    return '';
  }, [kind, single, sequence, stepIdx]);

  if (!hasHtml) {
    return (
      <CanvasEmpty
        icon={<IconMail width={20} height={20} />}
        title="No design yet"
        body="When the design agent finishes, the fully styled HTML email will render here — desktop or mobile viewport, ready to send."
      />
    );
  }

  const flow = kind === 'sequence' ? (sequence || []) : null;

  return (
    <div className="p-6 md:p-8 flex flex-col items-center gap-4">
      <div className="w-full max-w-[820px] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-[11px] tracking-wider uppercase font-semibold text-moss-700 dark:text-moss-400">
          <IconMail width={14} height={14} /> Designed email
        </div>
        <div className="flex items-center gap-3">
          {flow && flow.length > 1 && (
            <div className="inline-flex items-center gap-1 bg-white dark:bg-slate-900 border border-botanical-line dark:border-slate-700 rounded-lg p-1">
              {flow.map((_, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => setStepIdx(i)}
                  className={[
                    'px-2.5 py-1 text-[12px] rounded-md transition',
                    stepIdx === i
                      ? 'bg-moss-600 text-white'
                      : 'text-botanical-text2 dark:text-slate-400 hover:bg-cream-100 dark:hover:bg-slate-800',
                  ].join(' ')}
                >
                  Step {flow[i].step_number || i + 1}
                </button>
              ))}
            </div>
          )}
          <ViewportToggle viewport={viewport} setViewport={setViewport} />
        </div>
      </div>

      <div
        className="bg-white dark:bg-slate-900 border border-botanical-line dark:border-slate-700 rounded-2xl shadow-botanical overflow-hidden"
        style={{
          width: viewport === 'mobile' ? 390 : '100%',
          maxWidth: viewport === 'mobile' ? 390 : 820,
        }}
      >
        <div className="px-4 py-2 bg-cream-100 dark:bg-slate-800/60 border-b border-botanical-soft dark:border-slate-800 flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-clay-500/60" />
          <span className="h-2.5 w-2.5 rounded-full bg-amber-400/70" />
          <span className="h-2.5 w-2.5 rounded-full bg-moss-500/70" />
          <span className="ml-3 text-[11px] text-botanical-text3 dark:text-slate-500">
            {viewport === 'mobile' ? 'Mobile · 390px' : 'Desktop preview'}
          </span>
        </div>
        <iframe
          title="Designed email preview"
          srcDoc={html}
          sandbox="allow-same-origin"
          className="block w-full"
          style={{ height: viewport === 'mobile' ? 760 : 900, border: 0 }}
        />
      </div>

      <details className="w-full max-w-[820px] mt-2 rounded-xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900">
        <summary className="cursor-pointer px-4 py-2.5 text-[12.5px] font-semibold text-forest-700 dark:text-slate-200 select-none">
          View raw HTML
        </summary>
        <pre className="px-4 py-3 max-h-[400px] overflow-auto text-[11.5px] font-mono text-forest-700 dark:text-slate-300 bg-cream-100 dark:bg-slate-800/50 border-t border-botanical-soft dark:border-slate-800 whitespace-pre-wrap break-all">
          {html}
        </pre>
      </details>
    </div>
  );
}

function ViewportToggle({ viewport, setViewport }) {
  return (
    <div className="inline-flex items-center gap-1 bg-white dark:bg-slate-900 border border-botanical-line dark:border-slate-700 rounded-lg p-1">
      <button
        type="button"
        onClick={() => setViewport('desktop')}
        className={[
          'px-2.5 py-1 text-[12px] rounded-md transition',
          viewport === 'desktop'
            ? 'bg-moss-600 text-white'
            : 'text-botanical-text2 dark:text-slate-400 hover:bg-cream-100 dark:hover:bg-slate-800',
        ].join(' ')}
      >
        Desktop
      </button>
      <button
        type="button"
        onClick={() => setViewport('mobile')}
        className={[
          'px-2.5 py-1 text-[12px] rounded-md transition',
          viewport === 'mobile'
            ? 'bg-moss-600 text-white'
            : 'text-botanical-text2 dark:text-slate-400 hover:bg-cream-100 dark:hover:bg-slate-800',
        ].join(' ')}
      >
        Mobile
      </button>
    </div>
  );
}

// =============================================================
// Shared helpers
// =============================================================

// =============================================================
// Images tab — the images this campaign can use, one section per source
// =============================================================

const IMAGE_SECTIONS = [
  {
    key: 'attachment',
    label: 'Images you attached',
    note: 'Sent in the chat and described by the agent. It can use them in the email.',
  },
  {
    key: 'webpage',
    label: 'Images from webpages you shared',
    note: 'Taken from a webpage you linked in the chat and described by the agent. It can use them in the email.',
  },
  {
    key: 'generated',
    label: 'Generated images',
    note: 'Rendered by the designer for this campaign. Stored with your other images; the email can use them like any other.',
  },
  {
    key: 'homepage',
    label: 'Homepage images',
    note: 'Found on your homepage when your Foundation was built.',
  },
];

function SectionHead({ label, count, noun, note }) {
  return (
    <>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-display text-[20px] font-semibold text-forest-900 dark:text-slate-100">
          {label}
        </h2>
        <span className="text-[12px] text-botanical-text3 dark:text-slate-400">
          {count} {count === 1 ? noun : `${noun}s`}
        </span>
      </div>
      <p className="mt-1 text-[12.5px] text-botanical-text2 dark:text-slate-400">{note}</p>
    </>
  );
}

// What the agent calls an image or file — `image-5`, `att-4`. Shown on every tile
// so the user can name it in the chat. Nothing when the id is missing (a thread
// loaded from a backend older than `image_id`).
function IdBadge({ id }) {
  if (!id) return null;
  return (
    <span className="inline-flex items-center rounded-md border border-botanical-line dark:border-slate-700 bg-cream-100 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-forest-900 dark:text-slate-200">
      {id}
    </span>
  );
}

// Adds `[id]` to the message being written. Stops the click reaching the tile, so
// it mentions without opening the preview.
function MentionButton({ id, onMention }) {
  if (!id || !onMention) return null;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onMention(id);
      }}
      title={`Add [${id}] to your message`}
      className="inline-flex items-center gap-1 rounded-md border border-moss-300 dark:border-moss-500/40 px-2 py-0.5 text-[11.5px] font-medium text-moss-700 dark:text-moss-400 hover:bg-moss-50 dark:hover:bg-moss-500/15 transition"
    >
      <IconPlus width={11} height={11} /> Mention
    </button>
  );
}

// `PDF`, `DOCX`… from the file name, else from the MIME type.
function fileKind(file) {
  const name = file.file_name || '';
  const ext = name.includes('.') ? name.split('.').pop() : (file.mime_type || '').split('/').pop();
  return (ext || 'file').toUpperCase().slice(0, 6);
}

// One image, large, with its whole title and description — the grid tile clamps
// both. Closes on Escape, on the backdrop and on the X. "Mention" adds its id to
// the message and closes.
function ImageModal({ image, onClose, onMention }) {
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={image.title || 'Image'}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 md:p-8"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative flex max-h-full w-full max-w-[1100px] flex-col overflow-hidden rounded-2xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl md:flex-row"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-3 top-3 z-10 grid h-8 w-8 place-items-center rounded-full bg-white/90 dark:bg-slate-800/90 text-forest-900 dark:text-slate-100 hover:bg-white dark:hover:bg-slate-700 transition"
        >
          <IconX width={16} height={16} />
        </button>
        <div className="flex min-h-0 flex-1 items-center justify-center bg-cream-100 dark:bg-slate-950 p-4">
          <img
            src={image.image_url}
            alt={image.title || ''}
            className="max-h-[60vh] w-full object-contain md:max-h-[80vh]"
          />
        </div>
        <div className="flex max-h-[30vh] w-full shrink-0 flex-col overflow-y-auto border-t border-botanical-line dark:border-slate-800 p-5 md:max-h-[80vh] md:w-[340px] md:border-l md:border-t-0">
          <h3 className="pr-8 font-display text-[18px] font-semibold text-forest-900 dark:text-slate-100">
            {image.title || 'Untitled image'}
          </h3>
          {image.description ? (
            <p className="mt-2 whitespace-pre-line text-[13px] leading-relaxed text-botanical-text2 dark:text-slate-400">
              {image.description}
            </p>
          ) : (
            <p className="mt-2 text-[13px] italic text-botanical-text3 dark:text-slate-500">
              No description yet.
            </p>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            <IdBadge id={image.image_id} />
            <MentionButton
              id={image.image_id}
              onMention={
                onMention &&
                ((id) => {
                  onMention(id);
                  onClose();
                })
              }
            />
            <a
              href={image.image_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-moss-700 dark:text-moss-400 hover:underline"
            >
              <IconLink width={14} height={14} /> Open original
            </a>
            {image.page_url && (
              <a
                href={image.page_url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-moss-700 dark:text-moss-400 hover:underline"
              >
                <IconLink width={14} height={14} /> Open webpage
              </a>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// One file, with its whole title and description and a link to open it — the
// image preview's twin, for a brief or a PDF the agent reads but never embeds.
function FileModal({ file, onClose, onMention }) {
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={file.title || file.file_name || 'File'}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 md:p-8"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative flex w-full max-w-[560px] flex-col overflow-hidden rounded-2xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-3 top-3 z-10 grid h-8 w-8 place-items-center rounded-full bg-white/90 dark:bg-slate-800/90 text-forest-900 dark:text-slate-100 hover:bg-white dark:hover:bg-slate-700 transition"
        >
          <IconX width={16} height={16} />
        </button>
        <div className="flex items-center gap-4 border-b border-botanical-line dark:border-slate-800 bg-cream-100 dark:bg-slate-950 p-5">
          <div className="grid h-14 w-14 shrink-0 place-items-center rounded-xl bg-moss-100 dark:bg-moss-500/15 text-moss-700 dark:text-moss-400">
            <IconDoc width={24} height={24} />
          </div>
          <div className="min-w-0 pr-8">
            <div className="truncate text-[13px] font-medium text-forest-900 dark:text-slate-100">
              {file.file_name || file.attachment_id}
            </div>
            <div className="mt-0.5 text-[12px] text-botanical-text3 dark:text-slate-500">{fileKind(file)}</div>
          </div>
        </div>
        <div className="max-h-[60vh] overflow-y-auto p-5">
          <h3 className="font-display text-[18px] font-semibold text-forest-900 dark:text-slate-100">
            {file.title || file.file_name || 'Untitled file'}
          </h3>
          {file.description ? (
            <p className="mt-2 whitespace-pre-line text-[13px] leading-relaxed text-botanical-text2 dark:text-slate-400">
              {file.description}
            </p>
          ) : (
            <p className="mt-2 text-[13px] italic text-botanical-text3 dark:text-slate-500">
              No description yet.
            </p>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            <IdBadge id={file.attachment_id} />
            <MentionButton
              id={file.attachment_id}
              onMention={
                onMention &&
                ((id) => {
                  onMention(id);
                  onClose();
                })
              }
            />
            <a
              href={file.attachment_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-moss-700 dark:text-moss-400 hover:underline"
            >
              <IconLink width={14} height={14} /> Open file
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

// The images and files a campaign can use. Every tile shows its id and a "Mention"
// button that adds `[image-5]` / `[att-4]` to the message (`onMention`); clicking
// the tile opens it large.
function ImagesCanvas({ images, files, onMention }) {
  const [openImage, setOpenImage] = useState(null);
  const closeImage = useCallback(() => setOpenImage(null), []);
  const [openFile, setOpenFile] = useState(null);
  const closeFile = useCallback(() => setOpenFile(null), []);
  const sections = IMAGE_SECTIONS.filter((s) => (images?.[s.key] || []).length > 0);
  if (sections.length === 0 && !(files || []).length) {
    return (
      <CanvasEmpty
        icon={<IconImage width={20} height={20} />}
        title="No images yet"
        body="Images from your homepage appear here once the campaign is opened from a Foundation, and so does anything you attach in the chat or take from a webpage you link."
      />
    );
  }

  return (
    <div className="p-6 md:p-8 max-w-[960px] mx-auto">
      <div className="flex items-center gap-2 mb-3 text-[11px] tracking-wider uppercase font-semibold text-moss-700 dark:text-moss-400">
        <IconImage width={14} height={14} /> Image library
      </div>
      {sections.map((s) => {
        const list = images[s.key];
        return (
          <section key={s.key} className="mt-6 first:mt-0">
            <SectionHead label={s.label} count={list.length} noun="image" note={s.note} />
            <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              {list.map((img) => (
                // A div, not one button: the tile holds its own "Mention" button,
                // and a button inside a button is invalid. Was one <button> with
                // the same classes plus `text-left`.
                <div
                  key={img.image_url}
                  className="group flex flex-col rounded-xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden hover:border-moss-400 dark:hover:border-moss-500 transition"
                >
                  <button
                    type="button"
                    onClick={() => setOpenImage(img)}
                    title="View larger"
                    className="aspect-square overflow-hidden"
                  >
                    <img
                      src={img.image_url}
                      alt={img.title || ''}
                      loading="lazy"
                      className="h-full w-full object-contain p-2 group-hover:scale-[1.03] transition-transform"
                    />
                  </button>
                  {(img.title || img.image_id) && (
                    <div className="border-t border-botanical-line dark:border-slate-800 px-2.5 py-2">
                      {img.title && (
                        <button
                          type="button"
                          onClick={() => setOpenImage(img)}
                          className="block w-full text-left"
                        >
                          <div className="text-[12px] font-medium text-forest-900 dark:text-slate-100 line-clamp-2">
                            {img.title}
                          </div>
                          {img.description && (
                            <div className="mt-0.5 text-[11.5px] text-botanical-text2 dark:text-slate-400 line-clamp-3">
                              {img.description}
                            </div>
                          )}
                        </button>
                      )}
                      <div className="mt-1.5 flex items-center justify-between gap-2">
                        <IdBadge id={img.image_id} />
                        <MentionButton id={img.image_id} onMention={onMention} />
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        );
      })}
      {openImage && <ImageModal image={openImage} onClose={closeImage} onMention={onMention} />}
      {/* Files were a plain list of links opening the file, one per row. Restore: put
          back this <a> per file inside a `flex flex-col gap-2` div, in place of the grid
          below, and drop FileModal.
          <a key={f.attachment_id} href={f.attachment_url} target="_blank" rel="noopener noreferrer"
             className="flex items-start gap-3 rounded-xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-3 hover:border-moss-400 dark:hover:border-moss-500 transition">
            <IconBook width={16} height={16} className="mt-0.5 shrink-0 text-moss-700 dark:text-moss-400" />
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-forest-900 dark:text-slate-100 truncate">{f.title || f.file_name || f.attachment_id}</div>
              {f.description && (<div className="mt-0.5 text-[12px] text-botanical-text2 dark:text-slate-400 line-clamp-3">{f.description}</div>)}
            </div>
          </a> */}
      {(files || []).length > 0 && (
        <section className="mt-6 first:mt-0">
          <SectionHead
            label="Files you attached"
            count={files.length}
            noun="file"
            note="Read by the agent for context. Never placed in the email."
          />
          <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {files.map((f) => (
              <div
                key={f.attachment_id}
                className="group flex flex-col rounded-xl border border-botanical-line dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden hover:border-moss-400 dark:hover:border-moss-500 transition"
              >
                <button
                  type="button"
                  onClick={() => setOpenFile(f)}
                  title="View details"
                  className="aspect-square flex flex-col items-center justify-center gap-2 bg-cream-100 dark:bg-slate-950"
                >
                  <span className="grid h-14 w-14 place-items-center rounded-xl bg-moss-100 dark:bg-moss-500/15 text-moss-700 dark:text-moss-400 group-hover:scale-[1.05] transition-transform">
                    <IconDoc width={24} height={24} />
                  </span>
                  <span className="text-[11px] font-semibold tracking-wider text-botanical-text3 dark:text-slate-500">
                    {fileKind(f)}
                  </span>
                </button>
                <div className="border-t border-botanical-line dark:border-slate-800 px-2.5 py-2">
                  <button
                    type="button"
                    onClick={() => setOpenFile(f)}
                    className="block w-full text-left"
                  >
                    <div className="text-[12px] font-medium text-forest-900 dark:text-slate-100 line-clamp-2">
                      {f.title || f.file_name || f.attachment_id}
                    </div>
                    {f.description && (
                      <div className="mt-0.5 text-[11.5px] text-botanical-text2 dark:text-slate-400 line-clamp-3">
                        {f.description}
                      </div>
                    )}
                  </button>
                  <div className="mt-1.5 flex items-center justify-between gap-2">
                    <IdBadge id={f.attachment_id} />
                    <MentionButton id={f.attachment_id} onMention={onMention} />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      {openFile && <FileModal file={openFile} onClose={closeFile} onMention={onMention} />}
    </div>
  );
}

function CanvasEmpty({ icon, title, body }) {
  return (
    <div className="h-full flex items-center justify-center px-8 py-16">
      <div className="max-w-[420px] text-center">
        <div className="h-12 w-12 rounded-2xl bg-moss-100 dark:bg-moss-500/15 text-moss-700 dark:text-moss-400 grid place-items-center mx-auto">
          {icon}
        </div>
        <div className="mt-3 font-display text-[22px] font-semibold text-forest-900 dark:text-slate-100">
          {title}
        </div>
        <p className="mt-2 text-[13.5px] text-botanical-text2 dark:text-slate-400 leading-relaxed">
          {body}
        </p>
      </div>
    </div>
  );
}

function Markdown({ children }) {
  if (!children) return null;
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
    </div>
  );
}
