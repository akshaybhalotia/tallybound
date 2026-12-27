// The database worker, one for each tab. One tab leads (a Web Lock decides).
// The worker of that tab holds the local databases and talks to the server,
// with live updates. The workers of other tabs send the calls of their page to
// it over a BroadcastChannel. When the leading tab closes, the lock goes to a
// different tab, which then leads.

import type {Engine, EngineEvent} from './engine.ts';
import {Fault, type FaultData} from './faults.ts';
import * as readers from './check.ts';
import {workerScope} from './workerscope.ts';

// What pages can call, and if a call is safe to run two times. If a call that
// is ONCE goes to a leader that closes before it answers, the call possibly
// ran already. All other methods of the engine stay in the worker.
const AGAIN = true;
const ONCE = false;
const TABLE: Record<string, boolean> = {
  status: AGAIN,
  setup: AGAIN,
  whoami: AGAIN,
  newRecoveryCode: AGAIN,
  signUp: ONCE,
  signIn: ONCE,
  resetSignIn: ONCE,
  passkeyOptions: ONCE,
  passkeys: AGAIN,
  addPasskey: ONCE,
  reauthWithPasskey: ONCE,
  signInWithPasskey: ONCE,
  pushKey: AGAIN,
  savePushSubscription: AGAIN,
  removePushSubscription: ONCE,
  unlockWithRecoveryCode: ONCE,
  needsPassword: AGAIN,
  requireReauth: AGAIN,
  startPairing: ONCE,
  checkPairing: ONCE, // it deletes the pairing when it unlocks (review B.1.10)
  waitingDevice: AGAIN,
  approveDevice: ONCE,
  reauth: ONCE,
  changePassword: ONCE,
  recoveryCode: ONCE,
  replaceRecoveryCode: ONCE,
  signOut: ONCE,
  devices: AGAIN,
  revokeDevice: ONCE,
  hasPassword: AGAIN,
  listWorkspaces: AGAIN,
  createHousehold: ONCE,
  renameWorkspace: ONCE,
  setDisplayName: ONCE,
  attention: AGAIN,
  dismissAttention: AGAIN,
  members: AGAIN,
  roles: AGAIN,
  openInvites: AGAIN,
  invite: ONCE,
  cancelInvite: ONCE,
  checkInvite: AGAIN,
  requestJoin: ONCE,
  waitingToJoin: AGAIN,
  forgetJoin: AGAIN,
  setRole: ONCE,
  defineRole: ONCE,
  removeMember: ONCE,
  leave: ONCE,
  workspaceProblems: AGAIN,
  syncAll: AGAIN,
  catchUp: AGAIN,
  reverify: ONCE,
  forgetWorkspace: ONCE,
  isOnline: AGAIN,
  notifications: AGAIN,
  unreadNotifications: AGAIN,
  markRead: AGAIN,
  openAlert: ONCE,
  setMainCurrency: ONCE,
  accounts: AGAIN,
  addAccount: ONCE,
  editAccount: ONCE,
  closeAccount: ONCE,
  reopenAccount: ONCE,
  deleteAccount: ONCE,
  addEntry: ONCE,
  editEntry: ONCE,
  giveHead: ONCE,
  deleteEntry: ONCE,
  emiFromTransfer: ONCE,
  importView: AGAIN,
  saveColumns: ONCE,
  saveImport: ONCE,
  drain: ONCE,
  imports: AGAIN,
  undoView: AGAIN,
  undoImport: ONCE,
  headless: AGAIN,
  stickers: AGAIN,
  stickersOn: AGAIN,
  setStickers: ONCE,
  accountEntries: AGAIN,
  log: AGAIN,
  markLogSeen: AGAIN,
  reconcileView: AGAIN,
  saveReconcileDraft: AGAIN,
  saveReconcile: ONCE,
  memberAccounts: AGAIN,
  sharing: AGAIN,
  shareAccount: ONCE,
  budget: AGAIN,
  analytics: ONCE,
  headMonth: ONCE,
  tags: ONCE,
  tagEntries: ONCE,
  retag: ONCE,
  pivot: ONCE,
  views: ONCE,
  saveView: ONCE,
  deleteView: ONCE,
  exportData: ONCE,
  viewExport: ONCE,
  exportStatus: ONCE,
  setExportRemind: ONCE,
  setAutoExport: ONCE,
  consoleCopy: ONCE,
  snippets: ONCE,
  saveSnippet: ONCE,
  deleteSnippet: ONCE,
  drafts: ONCE,
  draft: ONCE,
  startDraft: ONCE,
  editDraft: ONCE,
  setDay: ONCE,
  startEarly: ONCE,
  undoEarly: ONCE,
  planHead: ONCE,
  unplanHead: ONCE,
  splitHead: ONCE,
  projection: ONCE,
  scenarios: ONCE,
  newScenario: ONCE,
  saveScenario: ONCE,
  deleteScenario: ONCE,
  draftFromScenario: ONCE,
  bringUpToDate: ONCE,
  deleteDraft: ONCE,
  makeLive: ONCE,
  headEntries: AGAIN,
  addGroup: ONCE,
  editGroup: ONCE,
  deleteGroup: ONCE,
  addHead: ONCE,
  editHead: ONCE,
  deleteHead: ONCE,
  history: AGAIN,
  restore: ONCE,
  addDebt: ONCE,
  editDebt: ONCE,
  deleteDebt: ONCE,
  settleUp: ONCE,
  deleteSettle: ONCE,
  debts: AGAIN,
  addRule: ONCE,
  changeRule: ONCE,
  ruleOnce: ONCE,
  stopRule: ONCE,
  deleteRule: ONCE,
  confirmDue: ONCE,
  skipDue: ONCE,
  repeating: AGAIN,
  rulePage: AGAIN,
  waitingDues: AGAIN,
  reminderPrefs: AGAIN,
  setReminderPrefs: ONCE,
  setStatementMinimum: ONCE,
  addMove: ONCE,
  deleteMove: ONCE,
  addHeld: ONCE,
  deleteHeld: ONCE,
  setMonthDay: ONCE,
  setRatio: ONCE,
  setShares: ONCE,
  answerTarget: ONCE,
  setExpected: ONCE,
  answerLeftovers: ONCE,
  savedCopy: AGAIN,
  checkWorkspace: ONCE,
  stopCheck: AGAIN,
  dismissSnapshotNotice: AGAIN,
};
const CALLS = new Set(Object.keys(TABLE));
// "visible" comes from this worker, not from the page.
const SAFE_AGAIN = new Set([
  'visible',
  ...Object.keys(TABLE).filter(c => TABLE[c]),
]);

type Call = {id: string; method: string; args: unknown[]};
type Reply = {
  id: string;
  result?: unknown;
  error?: {message: string; code?: string; data?: FaultData};
};

const tab = crypto.randomUUID();
const channel = new BroadcastChannel('tallybound');
let engine: Engine | null = null;
let leader: string | null = null; // the ID of a different tab, while it leads
let visible = false;
const unsent: Call[] = []; // the calls of this page, before a leader is known
// The calls of this page that went to the leader and have no answer yet.
const sent = new Map<string, Call>();

const page = workerScope();
/**
 * Send a message to the page of this tab.
 *
 * @param m - The message.
 * @returns Nothing (the result of postMessage).
 */
const toPage = (m: unknown) => page.postMessage(m, []);

/**
 * Send the calls again after a change of leader.
 *
 * The calls that never went out go now. The calls that went out and have no
 * answer go again only if that is safe. The worker reports all other calls (an
 * invite, a rotation) to the page, and does not run them two times.
 */
function resendUnanswered(): void {
  const lost = [...sent.values()];
  sent.clear();
  for (const c of unsent.splice(0)) dispatch(c);
  for (const c of lost) {
    if (SAFE_AGAIN.has(c.method)) dispatch(c);
    else
      toPage({
        id: c.id,
        error: {
          message:
            'Another Tallybound tab closed before this finished. Check, then try again.',
          code: 'try_again',
        },
      });
  }
}

/**
 * Run a call on the engine of this tab.
 *
 * @param c - The call.
 * @returns The reply, with the result or the error. The function catches
 *   the errors, and puts them in the reply.
 */
async function answer(c: Call): Promise<Reply> {
  try {
    if (!CALLS.has(c.method) && c.method !== 'visible')
      throw new Error(`unknown call ${c.method}`);
    if (c.method === 'status') return {id: c.id, result: engine!.status};
    if (c.method === 'visible')
      return {
        id: c.id,
        result: setVisible(readers.str(c.args[0]), readers.bool(c.args[1])),
      };
    const method: unknown = Reflect.get(engine!, c.method);
    if (typeof method !== 'function')
      throw new Error(`unknown call ${c.method}`);
    return {id: c.id, result: await Reflect.apply(method, engine, c.args)};
  } catch (e) {
    const r = readers.isRec(e) ? e : {};
    return {
      id: c.id,
      error: {
        message: String(r.message ?? e),
        code: typeof r.code === 'string' ? r.code : undefined,
        data: e instanceof Fault ? e.data : undefined,
      },
    };
  }
}

/**
 * Send a call to the engine: here if this tab leads, or to the leader.
 *
 * If there is no leader yet, the call waits.
 *
 * @param c - The call.
 */
function dispatch(c: Call): void {
  if (engine) void answer(c).then(toPage);
  else if (!leader) unsent.push(c);
  else {
    sent.set(c.id, c);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
    channel.postMessage({call: c, from: tab});
  }
}

// --- Live updates, while a tab is visible (one connection for each device)
// ---

const visibleTabs = new Set<string>();
let live: AbortController | null = null;

/**
 * Record if a tab is visible, and start or stop the live updates.
 *
 * @param fromTab - The ID of the tab.
 * @param isVisible - True if the tab is visible.
 */
function setVisible(fromTab: string, isVisible: boolean): void {
  if (isVisible) visibleTabs.add(fromTab);
  else visibleTabs.delete(fromTab);
  updateLive();
}

/**
 * Start or stop the live updates.
 *
 * The updates are live while a tab is visible and the engine is ready (signed
 * in and unlocked).
 */
function updateLive(): void {
  const wanted = visibleTabs.size > 0 && engine?.status === 'ready';
  if (wanted && !live) {
    // When the app opens or wakes, get the changes that it does not have first.
    void engine!.catchUp().catch(() => {});
    void keepLive((live = new AbortController()));
  } else if (!wanted && live) {
    live.abort();
    live = null;
  }
}

/**
 * Keep the live connection open until the controller aborts it.
 *
 * After each break, the worker waits before it connects again. The wait starts
 * at 1 second and doubles each time, to a maximum of 60 seconds.
 *
 * @param c - The controller that stops the connection.
 */
async function keepLive(c: AbortController): Promise<void> {
  for (let wait = 1000; !c.signal.aborted; wait = Math.min(wait * 2, 60000)) {
    await engine!.live(c.signal).catch(() => {});
    if (!c.signal.aborted) await new Promise(r => setTimeout(r, wait));
  }
}

// --- The leader ---

void navigator.locks.request('tallybound-leader', async () => {
  // These modules load only when this tab leads. A tab that follows never
  // starts libsodium or SQLite.
  const [{Api}, {Engine}, {openStorage}] = await Promise.all([
    import('./api.ts'),
    import('./engine.ts'),
    import('./storage.ts'),
  ]);
  engine = new Engine(
    new Api(fetch.bind(globalThis)),
    await openStorage(true),
    location.origin
  );
  await engine.start();
  engine.on((e: EngineEvent) => {
    if (e.type === 'status') updateLive();
    toPage({event: e});
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
    channel.postMessage({event: e});
  });
  leader = null;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
  channel.postMessage({leader: tab});
  resendUnanswered(); // the calls of this page, which now run here
  setVisible(tab, visible);
  return new Promise(() => {}); // lead until the tab closes
});

channel.addEventListener('message', async ({data}) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
  if (data.hello && engine) channel.postMessage({leader: tab});
  if (data.leader && !engine && data.leader !== leader) {
    leader = data.leader;
    resendUnanswered();
    dispatch({
      id: crypto.randomUUID(),
      method: 'visible',
      args: [tab, visible],
    });
  }
  if (data.call && engine)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
    channel.postMessage({reply: await answer(data.call), to: data.from});
  if (data.reply?.id && data.to === tab && sent.delete(data.reply.id))
    toPage(data.reply);
  if (data.event && !engine) toPage({event: data.event});
});
// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
channel.postMessage({hello: tab});

// --- The page of this tab ---

page.addEventListener('message', ({data}: MessageEvent<Call>) => {
  if (data.method === 'visible') {
    visible = readers.bool(data.args[0]);
    data.args = [tab, visible];
  }
  dispatch(data);
});
