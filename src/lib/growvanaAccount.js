// The Growvana platform account a chat belongs to — sent as `growvana_account_id` on
// every agent's /init (backend issue #346, memory shared across chats). An account
// is the platform account number; it owns Foundations and every chat on them.
//
// DUMMY until the real account reaches this app: three made-up account ids. A chat's
// account is picked from its Foundation id, so a Foundation and every chat on it get
// the same one (the backend refuses a chat whose account differs from its
// Foundation's). A chat with no Foundation (PDF, standalone) is picked by its own id.
// When the real accounts arrive, the backend's memory migration replaces these.
//
// The backend's `scripts/migrate_memory.py --plant-local` gives old local chats an
// account with this same list and rule (`DUMMY_ACCOUNT_IDS`, `dummy_account_for`), so
// a new chat opened here on an old Foundation sends the account it already holds.
// Change both together.

export const DUMMY_ACCOUNT_IDS = ['acct_7f3k29xq', 'acct_m4p81zdw', 'acct_q9v2t6hn'];

export function dummyAccountIdFor(id) {
  const key = String(id || '');
  let sum = 0;
  for (let i = 0; i < key.length; i += 1) sum = (sum + key.charCodeAt(i)) % 9973;
  return DUMMY_ACCOUNT_IDS[sum % DUMMY_ACCOUNT_IDS.length];
}
