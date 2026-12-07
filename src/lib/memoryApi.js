// The memory picker's data — which other chats a new chat learns from (backend issue
// #346). `POST /memory/tree` lists every chat holding at least one SHAREABLE line,
// account → project (Foundation) → agent → chat; `buildMemorySelection` turns the
// chats ticked in that tree into the `memory_selection` every agent's /init takes.
//
// `memory_selection` has three meanings, and the picker offers all three:
//   undefined → field left out: the agent's default (Email and Meta Ad read the
//               earlier chats on the same Foundation; the others read none)
//   []        → read nothing
//   [picks]   → read exactly these chats' shareable lines, once, at /init
//
// Inside an account pick a level left out means ALL of it, so the builder sends the
// shortest form: a whole account as `{ growvana_account_id }`, a whole project as
// `{ foundation_thread_id }`, a whole agent in a project as `{ agent }`. Chats with no
// project always go by `thread_ids` under `agents_across_projects`, because an agent
// named there WITHOUT `thread_ids` means that agent in every project of the account.

import { jsonHeaders } from './apiKey';
import { DUMMY_ACCOUNT_IDS } from './growvanaAccount';

const API_BASE = import.meta.env.VITE_API_BASE_URL;

// The project key for an account's chats that have no Foundation.
export const NO_PROJECT = '';

export const MEMORY_AGENT_LABELS = {
  foundation: 'Foundation',
  pdp: 'PDP',
  email: 'Email',
  meta_ad: 'Meta Ad',
  google_ad: 'Google Ad',
  tiktok_ad: 'TikTok Ad',
  forecasting: 'Forecasting',
};

export async function fetchMemoryTree(accountIds = DUMMY_ACCOUNT_IDS) {
  const res = await fetch(`${API_BASE}/memory/tree`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ growvana_account_ids: accountIds }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`memory tree failed (${res.status}): ${text || res.statusText}`);
  }
  return res.json();
}

export function threadKey(accountId, projectId, agent, threadId) {
  return [accountId, projectId, agent, threadId].join('\u0001');
}

// An account's projects, with its no-project chats as one more group at the end.
export function accountGroups(account) {
  const groups = account.foundations.map((f) => ({
    projectId: f.foundation_thread_id,
    label: f.company_name || f.foundation_thread_id,
    agents: f.agents,
  }));
  if (account.no_foundation) {
    groups.push({
      projectId: NO_PROJECT,
      label: 'No project (opened from a PDF)',
      agents: account.no_foundation.agents,
    });
  }
  return groups;
}

export function agentKeys(accountId, projectId, agentNode) {
  return agentNode.threads.map((t) => threadKey(accountId, projectId, agentNode.agent, t.thread_id));
}

export function groupKeys(accountId, group) {
  return group.agents.flatMap((a) => agentKeys(accountId, group.projectId, a));
}

export function accountKeys(account) {
  return accountGroups(account).flatMap((g) => groupKeys(account.growvana_account_id, g));
}

function agentPick(accountId, group, agentNode, checked) {
  const ticked = agentNode.threads
    .filter((t) => checked.has(threadKey(accountId, group.projectId, agentNode.agent, t.thread_id)))
    .map((t) => t.thread_id);
  if (!ticked.length) return null;
  const whole = ticked.length === agentNode.threads.length && group.projectId !== NO_PROJECT;
  return whole ? { agent: agentNode.agent } : { agent: agentNode.agent, thread_ids: ticked };
}

function accountPick(account, checked) {
  const accountId = account.growvana_account_id;
  const keys = accountKeys(account);
  const ticked = keys.filter((k) => checked.has(k)).length;
  if (!ticked) return null;
  if (ticked === keys.length) return { growvana_account_id: accountId };

  const foundations = [];
  const acrossProjects = [];
  for (const group of accountGroups(account)) {
    const agents = group.agents.map((a) => agentPick(accountId, group, a, checked)).filter(Boolean);
    if (!agents.length) continue;
    if (group.projectId === NO_PROJECT) {
      acrossProjects.push(...agents);
      continue;
    }
    const whole = groupKeys(accountId, group).every((k) => checked.has(k));
    foundations.push(
      whole ? { foundation_thread_id: group.projectId } : { foundation_thread_id: group.projectId, agents },
    );
  }
  const pick = { growvana_account_id: accountId };
  if (foundations.length) pick.foundations = foundations;
  if (acrossProjects.length) pick.agents_across_projects = acrossProjects;
  return pick;
}

// The ticked chats (a Set of `threadKey`s) → `memory_selection`. Nothing ticked → [].
export function buildMemorySelection(tree, checked) {
  if (!tree) return [];
  return tree.accounts.map((a) => accountPick(a, checked)).filter(Boolean);
}

// A multipart /init_with_pdf takes the selection as a JSON string form field.
export function appendMemorySelection(form, memory_selection) {
  if (memory_selection !== undefined) {
    form.append('memory_selection', JSON.stringify(memory_selection));
  }
}
