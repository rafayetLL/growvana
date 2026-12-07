import React, { useEffect, useRef, useState } from 'react';
import {
  MEMORY_AGENT_LABELS,
  accountGroups,
  accountKeys,
  agentKeys,
  buildMemorySelection,
  fetchMemoryTree,
  groupKeys,
  threadKey,
} from '../lib/memoryApi.js';

// Which other chats a new chat learns from (backend issue #346). Shown on each agent's
// start form; reports `memory_selection` through `onChange` — undefined for the agent's
// default, [] for nothing, or the picks built from the ticked chats. Only chats holding
// at least one SHAREABLE line are listed, since only those lines cross chats.
//
// Test UI: it lists the three dummy accounts in `growvanaAccount.js`.

const MODES = [
  { id: 'default', label: "Agent's default", hint: 'Email and Meta Ad read earlier chats on the same Foundation; the others read none.' },
  { id: 'none', label: 'Nothing', hint: 'Start with no memory from other chats.' },
  { id: 'pick', label: 'Choose chats', hint: 'Read the shareable memory of the chats ticked below.' },
];

function TriCheckbox({ keys, checked, onToggle, label, count }) {
  const ref = useRef(null);
  const on = keys.filter((k) => checked.has(k)).length;
  const all = keys.length > 0 && on === keys.length;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = on > 0 && !all;
  }, [on, all]);
  return (
    <label className="flex cursor-pointer items-center gap-2 py-0.5 text-[12.5px] text-ink-800 dark:text-slate-200">
      <input
        ref={ref}
        type="checkbox"
        checked={all}
        onChange={() => onToggle(keys, !all)}
        className="h-3.5 w-3.5 accent-brand-600"
      />
      <span className="min-w-0 truncate">{label}</span>
      {count != null && (
        <span className="shrink-0 text-[11px] text-ink-400 dark:text-slate-500">{count}</span>
      )}
    </label>
  );
}

function withKeys(checked, keys, on) {
  const next = new Set(checked);
  for (const k of keys) {
    if (on) next.add(k);
    else next.delete(k);
  }
  return next;
}

function chatCount(n) {
  return `${n} chat${n === 1 ? '' : 's'}`;
}

function lineCount(n) {
  return `${n} line${n === 1 ? '' : 's'}`;
}

function shortDate(iso) {
  return iso ? new Date(iso).toLocaleDateString() : '';
}

export default function MemoryPicker({ onChange, className = '' }) {
  const [mode, setMode] = useState('default');
  const [tree, setTree] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [checked, setChecked] = useState(() => new Set());
  const [open, setOpen] = useState(() => new Set());

  useEffect(() => {
    if (mode !== 'pick' || tree || loading || error) return;
    setLoading(true);
    fetchMemoryTree()
      .then(setTree)
      .catch((e) => setError(e.message || 'Could not load chats'))
      .finally(() => setLoading(false));
  }, [mode, tree, loading, error]);

  useEffect(() => {
    if (mode === 'default') onChange(undefined);
    else if (mode === 'none') onChange([]);
    else onChange(buildMemorySelection(tree, checked));
  }, [mode, tree, checked, onChange]);

  const toggle = (keys, on) => setChecked((prev) => withKeys(prev, keys, on));
  const toggleOpen = (key) => setOpen((prev) => withKeys(prev, [key], !prev.has(key)));
  const picked = checked.size;

  return (
    <div className={`rounded-xl border border-ink-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 ${className}`}>
      <h3 className="text-[14px] font-semibold text-ink-900 dark:text-slate-100">Memory from other chats</h3>
      <p className="mt-1 text-[12px] text-ink-500 dark:text-slate-400">
        What this chat learns from your other chats. It is read once, when the chat starts.
      </p>

      <div className="mt-3 flex flex-col gap-1.5">
        {MODES.map((m) => (
          <label key={m.id} className="flex cursor-pointer items-start gap-2 text-[12.5px] text-ink-800 dark:text-slate-200">
            <input
              type="radio"
              name="memory-mode"
              checked={mode === m.id}
              onChange={() => setMode(m.id)}
              className="mt-0.5 accent-brand-600"
            />
            <span>
              <span className="font-medium">{m.label}</span>
              <span className="text-ink-400 dark:text-slate-500"> — {m.hint}</span>
            </span>
          </label>
        ))}
      </div>

      {mode === 'pick' && (
        <div className="mt-3 max-h-80 overflow-y-auto thin-scroll rounded-lg border border-ink-100 p-3 dark:border-slate-800">
          {loading && <div className="text-[12px] text-ink-500 dark:text-slate-400">Loading chats…</div>}
          {error && (
            <div className="text-[12px] text-red-600 dark:text-red-300">
              {error}{' '}
              <button type="button" onClick={() => setError(null)} className="underline">
                Try again
              </button>
            </div>
          )}
          {tree && !tree.accounts.length && (
            <div className="text-[12px] text-ink-500 dark:text-slate-400">No chat has shareable memory yet.</div>
          )}
          {tree?.accounts.map((account) => {
            const accountId = account.growvana_account_id;
            return (
              <div key={accountId} className="mb-3 last:mb-0">
                <TriCheckbox
                  keys={accountKeys(account)}
                  checked={checked}
                  onToggle={toggle}
                  label={<span className="font-semibold">Account {accountId}</span>}
                  count={chatCount(account.thread_count)}
                />
                {accountGroups(account).map((group) => {
                  const openKey = threadKey(accountId, group.projectId, '', '');
                  const isOpen = open.has(openKey);
                  return (
                  <div key={group.projectId || 'no-project'} className="ml-5">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => toggleOpen(openKey)}
                        aria-label={isOpen ? 'Hide chats' : 'Show chats'}
                        className="w-4 shrink-0 text-[10px] text-ink-400 dark:text-slate-500"
                      >
                        {isOpen ? '▾' : '▸'}
                      </button>
                      <TriCheckbox
                        keys={groupKeys(accountId, group)}
                        checked={checked}
                        onToggle={toggle}
                        label={group.label}
                        count={chatCount(groupKeys(accountId, group).length)}
                      />
                    </div>
                    {isOpen && group.agents.map((agentNode) => (
                      <div key={agentNode.agent} className="ml-5">
                        <TriCheckbox
                          keys={agentKeys(accountId, group.projectId, agentNode)}
                          checked={checked}
                          onToggle={toggle}
                          label={MEMORY_AGENT_LABELS[agentNode.agent] || agentNode.agent}
                          count={chatCount(agentNode.thread_count)}
                        />
                        <div className="ml-5">
                          {agentNode.threads.map((t) => (
                            <TriCheckbox
                              key={t.thread_id}
                              keys={[threadKey(accountId, group.projectId, agentNode.agent, t.thread_id)]}
                              checked={checked}
                              onToggle={toggle}
                              label={<span className="font-mono text-[11.5px]">{t.thread_id}</span>}
                              count={`${lineCount(t.shareable_lines)} · ${shortDate(t.last_activity)}`}
                            />
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}

      {mode === 'pick' && tree && (
        <div className="mt-2 text-[11.5px] text-ink-500 dark:text-slate-400">
          {picked ? `${chatCount(picked)} picked.` : 'Nothing ticked — the chat will start with no memory from other chats.'}
        </div>
      )}
    </div>
  );
}
