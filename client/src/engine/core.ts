// The core of the engine: the device, the session, the workspaces, sync and the control entries (review C.3.3).
import * as wire from '../wire.ts';
import {Fault, keepFault} from '../faults.ts';
import {shortDay} from '../dates.ts';
import * as rules from '../rules.ts';
import * as f from '../formats.ts';
import {Api, ApiError, type Json} from '../api.ts';
import {
  DEVICE_SCHEMA,
  WORKSPACE_SCHEMA,
  type Db,
  type Storage,
} from '../storage.ts';
import * as snap from '../snapshot.ts';
import {
  MissingKey,
  NotSealedToYou,
  signControl,
  StopApplying,
  UpdateApp,
  Workspace,
  type Attention,
  type Entry,
  type Me,
  type Pending,
  readLogPage,
  readPending,
  readServerEntry,
} from '../workspace.ts';
import {
  ENTRY_TYPES,
  INVITE_DAYS,
  MEMBER_ACCOUNT_TYPES,
  sideAmount,
} from '../content.ts';
import {
  dayText,
  debtText,
  modelText,
  paidFromText,
  serverLogText,
  snapshotText,
} from '../alerts.ts';
import {formatAmount} from '../money.ts';
import {monthDays, localDay, monthName, type Flow} from '../months.ts';
import * as readers from '../check.ts';
import {
  AFTER_PULL,
  CHECK_IDLE_MS,
  DEBT_TYPES,
  KDF,
  KDF_MAX,
  LOCKED,
  REAUTH_MS,
  Refused,
  SEND_MAX,
  alertId,
  alertName,
  bundleOf,
  exchangePk,
  inviteOpen,
  keysOf,
  maybeBytes,
  memberAmount,
  newPassword,
  readAccount,
  readDevice,
  readMe,
  readNote,
  readPairing,
  readPasskey,
  reminderData,
  signKeys,
  sodium,
  stretch,
  tolerate,
  uuid,
  wrapKey,
  yourAccount,
  type AccountKeys,
  type AccountRow,
  type Bytes,
  type Device,
  type DeviceRow,
  type EngineEvent,
  type EntityView,
  type EntryOut,
  type JoinRequest,
  type LogView,
  type MemberView,
  type NoteData,
  type Notification,
  type OpenInvite,
  type Pairing,
  type Passkey,
  type ReminderData,
  type RoleSummary,
  type ServerMe,
  type Setup,
  type Status,
  type WorkspaceProblems,
  type WorkspaceSummary,
  type YourSide,
} from './shared.ts';
import type {Engine} from '../engine.ts';

// Without a live hint, a sync asks for the join requests at most this often.
const JOIN_ASK_MS = 10 * 60_000;

/**
 * The core of the engine: the device, the session, the workspaces, sync and the control entries.
 */
export abstract class EngineCore {
  // The parts above this one give these (review C.3.3).
  protected abstract accountName(ws: Workspace, id: Bytes): string | null;
  protected abstract checkLater(ws: Workspace): void;
  protected abstract copyMoves(home: Workspace): Promise<void>;
  protected abstract deviceName(
    ws: Workspace,
    deviceHex: string
  ): string | null;
  protected abstract entryJson(
    ws: Workspace,
    type: string,
    id: Bytes
  ): EntryOut;
  protected abstract fromSnapshot(ws: Workspace): Promise<Workspace>;
  protected abstract nameMap(
    hex: string,
    ws: Workspace,
    ids: Iterable<string>
  ): Promise<Record<string, {name: string | null; username: boolean}>>;
  protected abstract personalHex(): string | null;
  protected abstract reminderPrefs(): Promise<{at: string; off: string[]}>;
  protected abstract reminderText(
    ws: Workspace,
    d: ReminderData,
    today?: string
  ): {text: string; path: string};
  protected abstract snapshotLater(ws: Workspace): void;
  protected abstract snapshotListed(
    ws: Workspace,
    seq: number,
    device: string
  ): Promise<boolean>;
  protected abstract snapshotNotice(ws: Workspace): {
    seq: number;
    madeAt: number | null;
    maker: string | null;
    mine: boolean;
    replaced: boolean;
  } | null;
  protected abstract tellSnapshotFaults(ws: Workspace): Promise<void>;
  protected abstract topUpReminders(ws: Workspace): Promise<boolean>;
  protected abstract topUpRules(ws: Workspace): Promise<boolean>;
  protected abstract write(
    hex: string,
    entityType: string,
    entityId: Bytes,
    action: 'create' | 'update' | 'delete' | 'restore',
    fields: wire.Fields,
    sync?: boolean
  ): Promise<void>;
  protected abstract yourSide(
    ws: Workspace,
    type: string,
    id: Bytes,
    seq: number
  ): YourSide;

  readonly api: Api;
  protected storage: Storage;
  private origin: string;
  protected db!: Db;
  protected account: AccountRow | null = null;
  protected workspaces = new Map<string, Workspace>();
  private listeners = new Set<(e: EngineEvent) => void>();
  private reauthAt = 0;
  // For each workspace (and for "all"): the latest sync.
  private running = new Map<string, Promise<void>>();
  // For each workspace (and for "all"): one sync in the queue that did not
  // start yet.
  private waiting = new Map<string, Promise<void>>();
  // The data that each top-up ran on the last time (review C.4.1).
  private toppedUp = new Map<string, string>();
  // The workspaces where a join request can wait, and when this device last
  // asked. A save does not ask each time (review C.4).
  private joinHint = new Set<string>();
  private joinAsked = new Map<string, number>();
  protected currencyMemo = new WeakMap<
    Workspace,
    {key: string; map: Map<string, string>}
  >();
  protected cardKept: {
    k: string;
    c: ReturnType<Engine['cardStatus']>;
  } | null = null;
  private liveKept: {
    ws: Workspace;
    v: number;
    list: ReturnType<Workspace['liveEntries']>;
  } | null = null;
  /**
   * Get the live entries.
   *
   * Read them only one time while nothing changes (review C.4.8).
   *
   * @param ws - The workspace.
   * @returns The live entries.
   */
  protected liveOnce(ws: Workspace): ReturnType<Workspace['liveEntries']> {
    if (this.liveKept?.ws !== ws || this.liveKept.v !== ws.version)
      this.liveKept = {ws, v: ws.version, list: ws.liveEntries()};
    return this.liveKept.list;
  }
  // The joined workspaces where the display name of this member is not set
  // yet.
  private needsProfile = new Set<string>();
  // Workspace hex -> the cause of the failure of its last sync.
  // The value stays until a sync works.
  protected failures = new Map<string, string>();
  online = true;
  status: Status = 'signed_out';

  // The progress of each download, for the line that tells how much (7a).
  protected downloads = new Map<string, {got: number; size: number}>();

  // This device makes one snapshot at a time (Q2).
  protected snapshotting: Promise<void> = Promise.resolve();

  protected snapshotQueued = new Set<string>();

  // The snapshot limit of the server, from its last answer (review C.2.5).
  protected snapshotLimit = snap.MAX_BYTES;

  // The workspaces that the engine rebuilds from the full log
  // ("verify this workspace").
  private replayAll = new Set<string>();

  protected checks = new Map<
    string,
    {done: number; total: number; stop: boolean}
  >(); // the checks in progress, for Backups

  protected latestKept = new Map<
    string,
    {at: number; latest: snap.Latest | null}
  >(); // Backups reloads frequently during a check

  // The workspaces whose check waits for the user to stop saving.
  protected checkWaits = new Set<string>();

  // The time with no save before the monthly check starts.
  protected checkIdleMs = CHECK_IDLE_MS;

  // The time of the last save on this device.
  protected savedAt = 0;

  // For each household: the seqs of the two logs at the last pass of the
  // household that changed nothing.
  protected copied = new Map<string, string>();

  protected shared = new Map<string, string>();

  // The kept budgets, one for each workspace (see `budget`).
  protected budgets = new Map<
    string,
    {key: string; value: ReturnType<Engine['workBudget']>}
  >();

  protected flowsKept = new WeakMap<
    Workspace,
    {v: number; flows: Map<string, Flow[]>}
  >();

  protected accountsKept = new Map<
    string,
    {ws: Workspace; key: string; value: ReturnType<Engine['workAccounts']>}
  >();

  protected analyticsKept = new Map<
    string,
    {key: string; value: ReturnType<Engine['workAnalytics']>}
  >(); // The last range that a caller asked for, one for each workspace.

  protected logKept = new WeakMap<Workspace, {key: string; view: LogView}>();

  /**
   * Make the engine.
   *
   * @param api - The client for the server.
   * @param storage - The storage for the databases.
   * @param origin - The origin of the app, for the links of pairings and
   *   invites.
   */
  constructor(api: Api, storage: Storage, origin: string) {
    this.api = api;
    this.storage = storage;
    this.origin = origin;
  }

  /**
   * Add a listener for the events of the engine.
   *
   * @param listener - The listener.
   * @returns A function that removes the listener.
   */
  on(listener: (e: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Send an event to each listener.
   *
   * @param e - The event.
   */
  protected emit(e: EngineEvent): void {
    for (const l of this.listeners) l(e);
  }

  /**
   * Set the status, and tell the listeners.
   *
   * @param status - The new status.
   */
  private setStatus(status: Status): void {
    this.status = status;
    this.emit({type: 'status', status});
  }

  /**
   * Open the database of the device, and read the account.
   *
   * @returns The status: signed out, locked or ready.
   */
  async start(): Promise<Status> {
    await wire.ready;
    this.db = await this.storage.open('device', true, DEVICE_SCHEMA);
    const row = this.db.selectObject('select * from account');
    this.account = row ? readAccount(row) : null;
    this.status = !this.account
      ? 'signed_out'
      : this.account.umk
        ? 'ready'
        : 'locked';
    return this.status;
  }

  // --- The identity of this device ------------------------------------------

  /**
   * Get the ids and the keys of the user and of this device.
   *
   * @returns The ids and the keys.
   *   It includes the next exchange and identity keys if `pending_keys` has
   *   them.
   * @throws Error if the account is locked.
   * @throws Malformed if a column has an incorrect type.
   */
  protected me(): Me {
    const a = this.account;
    if (!a?.umk) throw new Fault('locked');
    const row = this.db.selectObject(
      'select exchange_sk, identity_seed from pending_keys'
    );
    const pending = row && {
      exchange_sk: readers.bytes(row.exchange_sk, 'exchange_sk'),
      identity_seed: readers.bytes(row.identity_seed, 'identity_seed'),
    };
    const next = pending && signKeys(pending.identity_seed);
    const identity = signKeys(a.identity_seed!);
    return {
      nextExchange: pending
        ? {pk: exchangePk(pending.exchange_sk), sk: pending.exchange_sk}
        : undefined,
      nextIdentity: next
        ? {pk: next.publicKey, sk: next.privateKey}
        : undefined,
      userId: a.user_id,
      deviceId: a.device_id,
      deviceSignSk: signKeys(a.device_sign_seed).privateKey,
      identityPk: identity.publicKey,
      identitySk: identity.privateKey,
      exchangePk: exchangePk(a.exchange_sk!),
      exchangeSk: a.exchange_sk!,
    };
  }

  /**
   * Get the user id of the account, as hex.
   *
   * @returns The user id, as hex.
   */
  protected get userHex(): string {
    return wire.hex(this.account!.user_id);
  }

  /**
   * Tell the user and the device of this engine.
   *
   * @returns The user id, the username, the device id and the device name.
   *   Or null if no account is signed in.
   */
  whoami(): {
    userId: string;
    username: string;
    deviceId: string;
    deviceName: string;
  } | null {
    const a = this.account;
    if (!a) return null;
    return {
      userId: uuid(a.user_id),
      username: a.username,
      deviceId: uuid(a.device_id),
      deviceName: a.device_name,
    };
  }

  /**
   * Calculate the fingerprint of an account.
   *
   * The fingerprint is the BLAKE2b of the public identity key and the public
   * exchange key, as 8 groups of 4 digits (protocol.md, Keys).
   *
   * @param identityPk - The public identity key.
   * @param exchangeKey - The public exchange key.
   * @returns The fingerprint.
   */
  static fingerprint(identityPk: Bytes, exchangeKey: Bytes): string {
    const h = wire.blake2b(wire.concat(identityPk, exchangeKey));
    const view = new DataView(h.buffer, h.byteOffset, h.length);
    return Array.from({length: 8}, (group, i) =>
      String(view.getUint32(i * 4) % 10000).padStart(4, '0')
    ).join(' ');
  }

  // --- Requests, with the state of the session ------------------------------

  /**
   * Set the online state, and tell the listeners if it changes.
   *
   * @param online - True if the device is online.
   */
  private setOnline(online: boolean): void {
    if (online === this.online) return;
    this.online = online;
    this.emit({type: 'online', online});
  }

  /**
   * Send a request, and keep the online state and the session state.
   *
   * If another device revoked this device, the call removes the copy on this
   * device. If the session ended, the status changes to `session_expired`.
   *
   * @param fn - The request.
   * @returns The response.
   * @throws The error of the request.
   */
  protected async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const result = await fn();
      this.setOnline(true);
      return result;
    } catch (e) {
      if (e instanceof ApiError) this.setOnline(e.code !== 'offline');
      if (e instanceof ApiError && e.code === 'device_revoked') {
        // Another device revoked this device. Thus, this copy goes
        // (protocol.md, Data on the device).
        await this.wipe();
        throw e;
      }
      if (e instanceof ApiError && e.code === 'not_signed_in' && this.account)
        this.setStatus('session_expired');
      throw e;
    }
  }

  /**
   * Send a GET request.
   *
   * @param path - The path of the endpoint.
   * @returns The response.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  protected get = (path: string): Promise<Json> =>
    this.call(() => this.api.get(path));
  /**
   * Send a POST request.
   *
   * @param path - The path of the endpoint.
   * @param body - The body of the request.
   * @returns The response.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  protected post = (path: string, body: Json = {}): Promise<Json> =>
    this.call(() => this.api.post(path, body));

  /**
   * Get the setup of the server.
   *
   * @returns The setup.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a field has the wrong type.
   */
  async setup(): Promise<Setup> {
    const r = await this.api.get('setup');
    return {
      first_account: readers.bool(r.first_account, 'first_account'),
      signups_open: readers.bool(r.signups_open, 'signups_open'),
      landing: readers.bool(r.landing, 'landing'),
      console: readers.bool(r.console, 'console'),
    };
  }

  // --- Sign-up and sign-in --------------------------------------------------

  /**
   * Make a new recovery code.
   *
   * @returns The recovery code, as text.
   */
  newRecoveryCode(): string {
    return wire.recoveryCodeText(f.random(20));
  }

  /**
   * Make the id and the keys of a new device.
   *
   * @param name - The name of the device.
   * @returns The device row.
   */
  private newDevice(name: string): DeviceRow {
    return {
      device_id: f.newId(),
      device_name: name,
      device_sign_seed: f.random(32),
      device_exchange_sk: f.random(32),
    };
  }

  /**
   * Write a device in the form that the server reads.
   *
   * @param d - The device.
   * @returns The id, the name and the public keys of the device.
   */
  private devicePayload(d: DeviceRow): {
    id: string;
    name: string;
    sign_pk: string;
    exchange_pk: string;
  } {
    return {
      id: uuid(d.device_id),
      name: d.device_name,
      sign_pk: wire.b64e(signKeys(d.device_sign_seed).publicKey),
      exchange_pk: wire.b64e(exchangePk(d.device_exchange_sk)),
    };
  }

  /**
   * Make the fields of the device entry for this device.
   *
   * @returns The id, the public keys and the name of the device.
   */
  private deviceEntryFields(): wire.Fields {
    const a = this.account!;
    return {
      device_id: a.device_id,
      sign_pk: signKeys(a.device_sign_seed).publicKey,
      exchange_pk: exchangePk(a.device_exchange_sk),
      notify_pk: exchangePk(a.notify_sk!),
      name: a.device_name,
    };
  }

  /**
   * Save the account on this device, and keep it in memory.
   *
   * @param a - The account.
   */
  private saveAccount(a: AccountRow): void {
    this.db.exec({
      sql: `insert or replace into account values (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      bind: [
        a.user_id,
        a.username,
        a.device_id,
        a.device_name,
        a.device_sign_seed,
        a.device_exchange_sk,
        a.umk,
        a.identity_seed,
        a.exchange_sk,
        a.notify_sk,
        a.recovery_code,
      ],
    });
    this.account = a;
  }

  /**
   * Make a new account, with this device and a personal workspace.
   *
   * The recovery code comes from `newRecoveryCode()`.
   * Before the sign-up, the screen shows the code.
   * Then the user confirms that the code is saved.
   *
   * @param o - The username, the password, the name of the device and the
   *   recovery code.
   * @throws Error if an account is signed in on this device.
   * @throws ApiError if the server refuses the sign-up.
   */
  async signUp(o: {
    username: string;
    password: string;
    deviceName: string;
    recoveryCode: string;
  }): Promise<void> {
    if (this.account) throw new Fault('signed_in');
    const userId = f.newId();
    const device = this.newDevice(o.deviceName);
    const umk = f.random(32);
    const bundle: f.KeyBundle = {
      identitySeed: f.random(32),
      exchangeSk: f.random(32),
      notifySk: f.random(32),
      recoveryCode: wire.recoveryCodeBytes(o.recoveryCode),
    };
    const {fields, passwordKey} = await newPassword(o.password);
    const account: AccountRow = {
      user_id: userId,
      username: o.username,
      ...device,
      ...keysOf(umk, bundle),
    };
    this.account = account; // Only in memory, until the server accepts it.
    const me = this.me();
    const ws = f.newId();
    const key = f.random(32);
    const entries = this.newWorkspaceEntries(me, ws, 'personal', key);
    let given: Json;
    try {
      given = await this.api.post('signup', {
        user_id: uuid(userId),
        username: o.username,
        ...fields,
        identity_pk: wire.b64e(me.identityPk),
        exchange_pk: wire.b64e(me.exchangePk),
        notify_pk: wire.b64e(exchangePk(bundle.notifySk)),
        private_bundle: wire.b64e(f.sealBundle(umk, userId, bundle)),
        umk_by_password: wire.b64e(
          f.lockUmk('password', passwordKey, userId, umk)
        ),
        umk_by_recovery: wire.b64e(
          f.lockUmk('recovery', wire.recoveryKey(o.recoveryCode), userId, umk)
        ),
        device: this.devicePayload(device),
        personal_workspace: {
          id: uuid(ws),
          entries,
          wrapped_key: wrapKey(0, userId, key, me.exchangePk).sealed,
        },
      });
    } catch (e) {
      this.account = null;
      throw e;
    }
    this.saveAccount(account);
    // A sign-up is a password check, also on the server.
    this.reauthAt = Date.now();
    await this.addWorkspace(ws, 'personal', true, null, false);
    // The first sync writes the profile, and sends it.
    this.needsProfile.add(wire.hex(ws));
    this.setStatus('ready');
    // One pass, with the response of the sign-up for the account.
    await this.syncAll(given);
  }

  /**
   * Make the first entries of a new workspace.
   *
   * The entries are `create`, then the certificate of this device.
   *
   * @param me - The ids and the keys of the user.
   * @param ws - The id of the workspace.
   * @param kind - The kind of the workspace.
   * @param key - The workspace key.
   * @returns The two signed entries.
   */
  private newWorkspaceEntries(
    me: Me,
    ws: Bytes,
    kind: string,
    key: Bytes
  ): Entry[] {
    const base = {v: 1, workspace_id: ws, signer: me.userId, time: Date.now()};
    const create = wire.encode({
      ...base,
      type: 'create',
      kind,
      key_commitment: wire.keyCommitment(ws, 0, key),
      identity_pk: me.identityPk,
      exchange_pk: me.exchangePk,
    });
    const device = wire.encode({
      ...base,
      type: 'device',
      prev: wire.controlHash(create),
      ...this.deviceEntryFields(),
    });
    return [
      signControl(create, me.identitySk),
      signControl(device, me.identitySk),
    ];
  }

  /**
   * Stretch a password with the salt and the settings that the server gives.
   *
   * @param username - The username.
   * @param password - The password.
   * @returns The auth key, the password key, and the challenge of the server
   *   (or null).
   * @throws Error if the server asks for password settings that Tallybound does
   *   not permit.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if the answer of the server has a field of the wrong
   *   type.
   */
  private async stretchFor(
    username: string,
    password: string
  ): Promise<{authKey: Bytes; passwordKey: Bytes; challenge: Bytes | null}> {
    const s = await this.api.post('salt', {username});
    const salt = wire.b64d(readers.str(s.salt, 'salt'));
    // T2b: If a server lowers these, it gets a password that is easy to guess.
    // Thus, never go below the minimum of protocol.md.
    // If a server raised them too much, the device would stop responding.
    /**
     * Find if a setting of the server is in the permitted range.
     *
     * @param k - The name of the setting.
     * @returns True if the value is a number from the minimum to the maximum.
     */
    const within = (k: 'opslimit' | 'memlimit') => {
      const v = s[k];
      return typeof v === 'number' && v >= KDF[k] && v <= KDF_MAX[k];
    };
    if (salt.length !== 16 || !within('opslimit') || !within('memlimit')) {
      throw new Fault('bad_kdf');
    }
    const [authKey, passwordKey] = wire.splitPassword(
      await stretch(
        password,
        salt,
        readers.num(s.opslimit),
        readers.num(s.memlimit)
      )
    );
    return {
      authKey,
      passwordKey,
      challenge: s.challenge
        ? wire.b64d(readers.str(s.challenge, 'challenge'))
        : null,
    };
  }

  /**
   * Sign in with a username and a password.
   *
   * @param o - The username, the password and the name of the device.
   * @returns The status after the sign-in: ready or locked.
   * @throws Error if the server asks for password settings that Tallybound does
   *   not permit, or if the keys of the account do not match.
   * @throws ApiError if the server refuses the sign-in.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  async signIn(o: {
    username: string;
    password: string;
    deviceName: string;
  }): Promise<Status> {
    const username = o.username.trim().toLowerCase();
    const {authKey, passwordKey, challenge} = await this.stretchFor(
      username,
      o.password
    );
    // A new sign-in on this device (after its session expired) keeps the
    // device and its saved copy.
    const same = this.account?.username === username;
    if (this.account && !same) await this.wipe();
    const device = same ? this.account! : this.newDevice(o.deviceName);
    // A device that this account already has signs the challenge.
    // Thus, the server can let it go past the limit for each username
    // (review A.13).
    const proof =
      same && challenge
        ? {
            challenge: wire.b64e(challenge),
            signature: wire.b64e(
              sodium.crypto_sign_detached(
                wire.signinDeviceSigningInput(
                  challenge,
                  device.device_id,
                  username
                ),
                signKeys(device.device_sign_seed).privateKey
              )
            ),
          }
        : undefined;
    const me = await this.post('signin', {
      username,
      auth_key: wire.b64e(authKey),
      device: this.devicePayload(device),
      ...(proof ? {device_proof: proof} : {}),
    });
    if (!same)
      this.saveAccount({
        ...device,
        user_id: f.uuidBytes(readers.str(me.user_id, 'user_id')),
        username,
        ...LOCKED,
      });
    this.reauthAt = Date.now();
    if (this.account!.umk) {
      this.setStatus('ready');
    } else if (me.umk_by_password) {
      this.unlock(
        f.unlockUmk(
          'password',
          passwordKey,
          this.account!.user_id,
          wire.b64d(readers.str(me.umk_by_password, 'umk_by_password'))
        ),
        me
      );
    } else {
      // This occurs after a sign-in reset.
      // Unlock with another device or with the recovery code.
      this.setStatus('locked');
    }
    if (this.status === 'ready') await this.syncAll(me);
    return this.status;
  }

  // --- Passkeys -------------------------------------------------------------
  // The page runs the prompt of the browser, because it cannot run in a worker.
  // Then the page gives the result back.

  /**
   * Get the passkey options for the browser.
   *
   * The page gives the options to the browser as they came.
   *
   * @param kind - The step: register, sign in or reauth.
   * @returns The options.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async passkeyOptions(kind: 'register' | 'signin' | 'reauth'): Promise<Json> {
    return kind === 'signin'
      ? this.api.post('passkeys/signin/options')
      : this.post(`passkeys/${kind}/options`);
  }

  /**
   * Get the passkeys of the account.
   *
   * @returns The passkeys.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a passkey is not valid.
   */
  async passkeys(): Promise<Passkey[]> {
    return readers.listOf(
      (await this.get('passkeys')).passkeys,
      readPasskey,
      'passkeys'
    );
  }

  /**
   * Add a passkey to the account.
   *
   * @param credential - The credential from the browser.
   * @param name - The name of the passkey.
   * @throws ApiError if the server refuses the passkey.
   */
  async addPasskey(credential: Json, name: string): Promise<void> {
    await this.post('passkeys/register', {credential, name});
  }

  /**
   * Confirm the identity of the user again with a passkey (a reauth).
   *
   * @param credential - The credential from the browser.
   * @throws ApiError if the server refuses the passkey.
   */
  async reauthWithPasskey(credential: Json): Promise<void> {
    await this.post('passkeys/reauth', {credential});
    this.reauthAt = Date.now();
  }

  // --- Push ------------------------------------------------------------------
  // The page subscribes in the browser.
  // The server keeps one push subscription for each device.

  /**
   * Get the public key of the server for push.
   *
   * @returns The public key.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if the key is not a string.
   */
  async pushKey(): Promise<string> {
    return readers.str((await this.get('push/key')).public_key, 'public_key');
  }

  /**
   * Send the push subscription of this device to the server.
   *
   * @param subscription - The push subscription, as the browser gives it.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async savePushSubscription(subscription: Json): Promise<void> {
    // Send it again when the browser changes it, and also one time each day.
    // The server removes a push subscription that the push service calls gone.
    const body = {endpoint: subscription.endpoint, keys: subscription.keys};
    const sent = JSON.stringify(body);
    if (
      this.db.selectValue(
        'select 1 from push_sent where subscription = ? and at > ?',
        [sent, Date.now() - 86_400_000]
      )
    )
      return;
    await this.post('push/subscription', body);
    this.db.exec({
      sql: 'insert or replace into push_sent values (1, ?, ?)',
      bind: [sent, Date.now()],
    });
  }

  /**
   * Remove the push subscription of this device from the server.
   *
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async removePushSubscription(): Promise<void> {
    await this.call(() => this.api.request('DELETE', 'push/subscription'));
    this.db.exec('delete from push_sent');
  }

  /**
   * Sign in with a passkey.
   *
   * A passkey signs in, but it does not unlock the data (protocol.md).
   * Thus, a new device stays locked until it gets approval, or until the user
   * gives the recovery code.
   * A new sign-in on this device (after its session expired) keeps the device
   * as it was.
   *
   * @param credential - The credential from the browser.
   * @param deviceName - The name for a new device.
   * @returns The status after the sign-in: ready or locked.
   * @throws ApiError if the server refuses the passkey.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  async signInWithPasskey(
    credential: Json,
    deviceName: string
  ): Promise<Status> {
    const a = this.account;
    const device = a ?? this.newDevice(deviceName);
    const me = await this.post('passkeys/signin', {
      credential,
      device: this.devicePayload(device),
    });
    if (!a)
      this.saveAccount({
        ...device,
        user_id: f.uuidBytes(readers.str(me.user_id, 'user_id')),
        username: readers.str(me.username, 'username'),
        ...LOCKED,
      });
    this.reauthAt = Date.now();
    this.setStatus(this.account!.umk ? 'ready' : 'locked');
    if (this.status === 'ready') await this.syncAll(me);
    return this.status;
  }

  /**
   * Sign in with the one-time link that the server admin printed
   * (`reset_signin`).
   *
   * This sets a new password and signs in.
   * But the data stays locked until a device approval or the recovery code.
   * Then `changePassword()` locks the master key with the password.
   *
   * @param o - The link, the new password and the name of the device.
   * @returns The status, which is locked.
   * @throws ApiError if the server refuses the link.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  async resetSignIn(o: {
    link: string;
    password: string;
    deviceName: string;
  }): Promise<Status> {
    const token = o.link.slice(o.link.indexOf('#') + 1);
    if (this.account) await this.wipe();
    const device = this.newDevice(o.deviceName);
    const me = await this.api.post('reset-signin', {
      token,
      ...(await newPassword(o.password)).fields,
      device: this.devicePayload(device),
    });
    this.saveAccount({
      ...device,
      user_id: f.uuidBytes(readers.str(me.user_id, 'user_id')),
      username: readers.str(me.username, 'username'),
      ...LOCKED,
    });
    this.reauthAt = Date.now();
    this.setStatus('locked');
    return this.status;
  }

  /**
   * Open the key bundle with the master key.
   *
   * Then make sure that it matches the public keys of the account.
   *
   * @param umk - The master key.
   * @param me - The account, as the server tells it.
   * @throws Error if the master key does not open the key bundle, or if the
   *   keys do not match.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  private unlock(umk: Bytes, me: Json): void {
    const a = this.account!;
    let b: f.KeyBundle;
    try {
      b = f.openBundle(
        umk,
        a.user_id,
        wire.b64d(readers.str(me.private_bundle, 'private_bundle'))
      );
    } catch {
      throw new Fault('master_key_wrong');
    }
    const ok =
      wire.equal(
        signKeys(b.identitySeed).publicKey,
        wire.b64d(readers.str(me.identity_pk, 'identity_pk'))
      ) &&
      wire.equal(
        exchangePk(b.exchangeSk),
        wire.b64d(readers.str(me.exchange_pk, 'exchange_pk'))
      ) &&
      wire.equal(
        exchangePk(b.notifySk),
        wire.b64d(readers.str(me.notify_pk, 'notify_pk'))
      );
    if (!ok) throw new Fault('keys_mismatch');
    this.saveAccount({...a, ...keysOf(umk, b)});
    this.setStatus('ready');
  }

  /**
   * Unlock this device with the recovery code.
   *
   * @param code - The recovery code.
   * @throws Error if the recovery code is not correct, or if the keys of the
   *   account do not match.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async unlockWithRecoveryCode(code: string): Promise<void> {
    const me = await this.get('me');
    let umk: Bytes;
    try {
      umk = f.unlockUmk(
        'recovery',
        wire.recoveryKey(code),
        this.account!.user_id,
        wire.b64d(readers.str(me.umk_by_recovery, 'umk_by_recovery'))
      );
    } catch {
      throw new Fault('recovery_wrong');
    }
    this.unlock(umk, me);
    await this.syncAll(me);
  }

  /**
   * Find if the user must set a password again.
   *
   * This is for an unlock without the password (device approval or recovery
   * code). A user whose sign-in was reset sets a password again.
   * Then the password also unlocks the data.
   *
   * @returns True if the account has a password, but the password does not
   *   lock the master key.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async needsPassword(): Promise<boolean> {
    // The data of the last sync, if there was a sync.
    const me = this.lastMe ?? readMe(await this.get('me'));
    return me.has_password === true && !me.umk_by_password;
  }

  // --- Approval of a new device (protocol.md, Adding a device) --------------

  /**
   * Start a pairing, on the new device.
   *
   * The new device is signed in, but it is still locked.
   * The screen shows the link (as a QR code) and the code to type.
   *
   * @returns The link and the code.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  async startPairing(): Promise<{link: string; code: string}> {
    const a = this.account!;
    const secret = f.random(15);
    const pk = exchangePk(a.device_exchange_sk);
    const r = await this.post('pairing', {
      exchange_pk: wire.b64e(pk),
      mac: wire.b64e(wire.pairingMac(secret, pk)),
    });
    this.db.exec({
      sql: 'insert or replace into pairing values (1, ?, ?)',
      bind: [readers.str(r.id, 'id'), secret],
    });
    return {
      link: f.pairingLink(this.origin, {secret, exchangePk: pk}),
      code: f.pairingCode(secret),
    };
  }

  /**
   * Do one check for approval, on the new device.
   *
   * @returns True when the device is unlocked.
   *   False if the pairing does not have approval yet.
   * @throws Error if no pairing started, or if the approval did not come from
   *   the other device of the user.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a column or a value from the server has an incorrect
   *   type.
   */
  async checkPairing(): Promise<boolean> {
    const a = this.account!;
    const row = this.db.selectObject('select pairing_id, secret from pairing');
    if (!row) throw new Fault('approve_again');
    const p = {
      pairing_id: readers.str(row.pairing_id, 'pairing_id'),
      secret: readers.bytes(row.secret, 'secret'),
    };
    const r = await this.get(`pairing/${p.pairing_id}`);
    if (r.status !== 'approved') return false;
    const sealed = wire.b64d(readers.str(r.sealed_umk, 'sealed_umk'));
    if (
      !wire.equal(
        wire.pairingMac(p.secret, sealed),
        wire.b64d(readers.str(r.mac, 'mac'))
      )
    )
      throw new Fault('approval_not_yours');
    const umk = sodium.crypto_box_seal_open(
      sealed,
      exchangePk(a.device_exchange_sk),
      a.device_exchange_sk
    );
    this.db.exec('delete from pairing');
    const me = await this.get('me');
    this.unlock(umk, me);
    await this.syncAll(me);
    return true;
  }

  /**
   * Find the name of a new device that waits, on an existing device.
   *
   * The screen shows the name before the approval.
   * The new device chose the name.
   * Thus, the name is a cue, but it is not a check.
   *
   * @param scannedOrTyped - The scanned link or the typed code.
   * @returns The name of the new device.
   * @throws Error if no new device waits with that code.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async waitingDevice(scannedOrTyped: string): Promise<string> {
    return (await this.waitingPairing(scannedOrTyped)).match.device_name;
  }

  /**
   * Approve a new device: send the master key to it, sealed.
   *
   * @param scannedOrTyped - The scanned link or the typed code.
   * @returns The name of the new device.
   * @throws ApiError if the last reauth is too old (D6), if the device is
   *   offline, or if the server gives an error.
   * @throws Error if no new device waits with that code.
   */
  async approveDevice(scannedOrTyped: string): Promise<string> {
    this.requireReauth(); // D6
    const {match, secret} = await this.waitingPairing(scannedOrTyped);
    const sealed = sodium.crypto_box_seal(
      this.account!.umk!,
      wire.b64d(match.exchange_pk)
    );
    await this.post(`pairing/${match.id}`, {
      sealed_umk: wire.b64e(sealed),
      mac: wire.b64e(wire.pairingMac(secret, sealed)),
    });
    return match.device_name;
  }

  /**
   * Find the new device that the link or the code refers to.
   *
   * The match uses its secret, and never other data that the page sends.
   *
   * @param scannedOrTyped - The scanned link or the typed code.
   * @returns The pairing and the secret.
   * @throws Error if no new device waits with that code.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  private async waitingPairing(
    scannedOrTyped: string
  ): Promise<{match: Pairing; secret: Bytes}> {
    let secret: Bytes;
    let pk: Bytes | null = null;
    try {
      ({secret, exchangePk: pk} = f.parsePairingLink(scannedOrTyped));
    } catch {
      secret = f.pairingCodeSecret(scannedOrTyped);
    }
    const pairings = readers.listOf(
      (await this.get('pairing/waiting')).pairings,
      readPairing,
      'pairings'
    );
    // For a typed code, the key comes from the server.
    // Thus, the MAC with the typed secret proves that it is the key of the new
    // device.
    const match = pairings.find(p => {
      const key = wire.b64d(p.exchange_pk);
      return (
        (!pk || wire.equal(pk, key)) &&
        wire.equal(wire.pairingMac(secret, key), wire.b64d(p.mac))
      );
    });
    if (!match) throw new Fault('no_waiting_device');
    return {match, secret};
  }

  // --- Sensitive steps (D6) -------------------------------------------------

  /**
   * Confirm the password again, for sensitive steps.
   *
   * @param password - The password.
   * @throws ApiError if the server refuses the password.
   */
  async reauth(password: string): Promise<void> {
    await this.checkPassword(password);
  }

  /**
   * Make sure that the password is correct, with the server.
   *
   * @param password - The password.
   * @returns The `password_key`, after the server confirms the password.
   * @throws ApiError if the server refuses the password.
   */
  private async checkPassword(password: string): Promise<Bytes> {
    const {authKey, passwordKey} = await this.stretchFor(
      this.account!.username,
      password
    );
    await this.post('reauth', {auth_key: wire.b64e(authKey)});
    this.reauthAt = Date.now();
    return passwordKey;
  }

  /**
   * Make sure that the last reauth is not older than 5 minutes.
   *
   * The page also uses this for its own sensitive steps.
   * For example, the page uses it to turn the app lock on or off.
   *
   * @throws ApiError `reauth_required` if the last reauth is too old.
   */
  requireReauth(): void {
    if (Date.now() - this.reauthAt > REAUTH_MS)
      throw new ApiError(403, 'reauth_required', {
        message: 'Type your password again first.',
      });
  }

  /**
   * Set a new password, and lock the master key with it.
   *
   * @param password - The new password.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async changePassword(password: string): Promise<void> {
    const a = this.account!;
    const {fields, passwordKey} = await newPassword(password);
    await this.post('password', {
      ...fields,
      umk_by_password: wire.b64e(
        f.lockUmk('password', passwordKey, a.user_id, a.umk!)
      ),
    });
    this.reauthAt = Date.now();
  }

  /**
   * Get the recovery code of the account.
   *
   * @returns The recovery code, as text.
   * @throws ApiError `reauth_required` if the last reauth is too old.
   */
  recoveryCode(): string {
    this.requireReauth();
    return wire.recoveryCodeText(this.account!.recovery_code!);
  }

  /**
   * Replace the recovery code with a new code.
   *
   * The server gets a new recovery copy of the master key, and a key bundle
   * that holds the new code.
   *
   * @returns The new recovery code.
   * @throws ApiError if the last reauth is too old, if the device is offline,
   *   or if the server gives an error.
   */
  async replaceRecoveryCode(): Promise<string> {
    this.requireReauth();
    const a = this.account!;
    const code = this.newRecoveryCode();
    const raw = wire.recoveryCodeBytes(code);
    const bundle = {...bundleOf(a), recoveryCode: raw};
    await this.post('recovery', {
      umk_by_recovery: wire.b64e(
        f.lockUmk('recovery', wire.recoveryKey(code), a.user_id, a.umk!)
      ),
      private_bundle: wire.b64e(f.sealBundle(a.umk!, a.user_id, bundle)),
    });
    this.saveAccount({...a, recovery_code: raw});
    return code;
  }

  // --- Sign-out and the removal of the data ---------------------------------

  /**
   * Sign out of this device.
   *
   * First, this sends the changes that wait.
   * It returns the changes that it still cannot send (for example, offline).
   * Then it erases nothing, unless `erase` is set. The page asks first.
   *
   * A sign-out or a lost report of another device that did not finish is in
   * the list too, with the entity type "device" and no workspace. Only this
   * device can finish it (review B.1.7).
   *
   * @param erase - True to sign out and erase the changes that it cannot send.
   * @returns The changes that it cannot send, or an empty list after the
   *   sign-out.
   */
  async signOut(
    erase = false
  ): Promise<
    Array<{workspace_id: string; entity_type: string; action: string}>
  > {
    if (this.status === 'ready') await this.syncAll().catch(() => {});
    const unsent = this.db.selectObjects(
      'select workspace_id, entity_type, action from outbox order by id'
    );
    const revoking = this.db.selectObjects('select lost from revoking');
    if ((unsent.length || revoking.length) && !erase)
      return [
        ...unsent.map(r => ({
          workspace_id: wire.hex(readers.bytes(r.workspace_id)),
          entity_type: readers.str(r.entity_type, 'entity_type'),
          action: readers.str(r.action, 'action'),
        })),
        ...revoking.map(r => ({
          workspace_id: '',
          entity_type: 'device',
          action: r.lost ? 'lost' : 'sign_out',
        })),
      ];
    // Send no alerts to a browser where no one is signed in.
    await this.removePushSubscription().catch(() => {});
    await this.api.post('signout').catch(() => {});
    // A request that did not complete yet now finds no session.
    // Thus, the status is signed out, not "session expired".
    this.account = null;
    await this.wipe();
    return [];
  }

  /**
   * Remove all the data on this device, and set the status to signed out.
   */
  async wipe(): Promise<void> {
    await this.storage.wipe();
    this.workspaces.clear();
    this.toppedUp.clear();
    this.joinHint.clear();
    this.joinAsked.clear();
    this.account = null;
    this.lastMe = null;
    this.copied.clear();
    this.db = await this.storage.open('device', true, DEVICE_SCHEMA);
    this.setStatus('signed_out');
  }

  // --- Devices ---------------------------------------------------------------

  /**
   * List the devices of the account.
   *
   * The list has the devices that the server lists.
   * It also has each revoke that this device started but did not complete.
   * (The server does not list those now.)
   *
   * @returns The devices.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a device is not valid.
   */
  async devices(): Promise<Device[]> {
    const unfinished = this.db
      .selectObjects('select device_id, name, lost from revoking')
      .map((r): Device => ({
        id: uuid(readers.bytes(r.device_id)),
        name: readers.str(r.name, 'name'),
        unfinished: r.lost ? 'lost' : 'signed_out',
      }));
    const listed = readers
      .listOf((await this.get('devices')).devices, readDevice, 'devices')
      .filter(d => !unfinished.some(u => u.id === d.id));
    // Also show your certificates in the logs that the server did not list.
    // Thus, the server cannot hide one from you (review B.1.2).
    const shown = new Set([...listed, ...unfinished].map(d => d.id));
    const unlisted = new Map<string, Device>();
    for (const ws of await this.activeWorkspaces()) {
      for (const [hex, c] of ws.state.devices) {
        const id = uuid(wire.fromHex(hex));
        if (c.userId === this.userHex && !c.revoked && !shown.has(id))
          unlisted.set(id, {id, name: c.name, unlisted: true});
      }
    }
    return [...listed, ...unfinished, ...unlisted.values()];
  }

  /**
   * Tell if the account has a password.
   *
   * An account with passkeys only confirms "Report lost" with a passkey (D7).
   *
   * @returns True if the account has a password.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async hasPassword(): Promise<boolean> {
    return (await this.get('me')).has_password !== false;
  }

  /**
   * Revoke another of your devices (after a reauth).
   *
   * If the device is lost or stolen, the keys of the account are also replaced
   * (D7). The password is necessary to lock the new master key.
   * The function returns the new recovery code, and the screen must show it.
   * It is safe to run this again after a failure. It skips the steps that are
   * done.
   *
   * @param deviceId - The id of the device.
   * @param lost - True if the device is lost or stolen.
   * @param password - The password, to lock the new master key.
   * @returns The new recovery code if the device is lost, or null if not.
   * @throws Error if the password is necessary, but it is not given.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  async revokeDevice(
    deviceId: string,
    lost: boolean,
    password?: string
  ): Promise<string | null> {
    // D7 locks the new master key with the password.
    // Thus, the password check occurs before a change occurs.
    const passwordKey =
      lost && password !== undefined
        ? await this.checkPassword(password)
        : null;
    if (lost && !passwordKey && (await this.get('me')).has_password)
      throw new Fault('password_for_keys');
    // With no password, a recent passkey check confirms it (D7, review B.1.9).
    if (lost && !passwordKey) this.requireReauth();
    // The device stays in the list, with Finish, until all the steps are done.
    // It gets its name while the server still lists it.
    // A retry keeps that name.
    const id = f.uuidBytes(deviceId);
    const retry = !!this.db.selectValue(
      'select 1 from revoking where device_id = ?',
      [id]
    );
    const name =
      readers
        .listOf((await this.get('devices')).devices, readDevice, 'devices')
        .find(d => d.id === deviceId)?.name ?? 'A device';
    this.db.exec({
      sql: 'insert into revoking values (?, ?, ?) on conflict (device_id) do update set lost = max(lost, excluded.lost)',
      bind: [id, name, lost ? 1 : 0],
    });
    try {
      await this.post(`devices/${deviceId}/revoke`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        // An earlier try revoked it.
      } else {
        // The server refused a first try (for example, the password check is
        // too old). Nothing occurred, thus there is nothing to finish.
        // After a retry, a server error or no connection, the device stays in
        // the list. The server possibly received an earlier try.
        if (
          !retry &&
          e instanceof ApiError &&
          e.status >= 400 &&
          e.status < 500
        )
          this.db.exec({
            sql: 'delete from revoking where device_id = ?',
            bind: [id],
          });
        throw e;
      }
    }
    for (const ws of await this.activeWorkspaces()) {
      // Its certificate possibly arrived after this device last read the log.
      await this.pull(ws);
      const cert = ws.state.devices.get(wire.hex(id));
      if (cert && !cert.revoked)
        await this.postControl(ws, () => ({
          type: 'revoke-device',
          fields: {device_id: id, lost},
        }));
    }
    const code = lost ? await this.replaceKeys(passwordKey) : null;
    this.db.exec({sql: 'delete from revoking where device_id = ?', bind: [id]});
    return code;
  }

  /**
   * Replace the keys of the account, after the revoke of a lost device.
   *
   * You can run this again after a failure.
   * It saves the new keys before the first workspace gets them.
   * If it runs again, it uses the same keys.
   *
   * @param passwordKey - The key to lock the new master key, or null if the
   *   account has no password.
   * @returns The new recovery code.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  private async replaceKeys(passwordKey: Bytes | null): Promise<string> {
    const a = this.account!;
    const old = this.me();
    const row = this.db.selectObject(
      'select umk, identity_seed, exchange_sk, notify_sk, recovery_code from pending_keys'
    );
    let p: AccountKeys | undefined = row && {
      umk: maybeBytes(row.umk, 'umk'),
      identity_seed: maybeBytes(row.identity_seed, 'identity_seed'),
      exchange_sk: maybeBytes(row.exchange_sk, 'exchange_sk'),
      notify_sk: maybeBytes(row.notify_sk, 'notify_sk'),
      recovery_code: maybeBytes(row.recovery_code, 'recovery_code'),
    };
    if (!p) {
      p = {
        umk: f.random(32),
        identity_seed: f.random(32),
        exchange_sk: f.random(32),
        notify_sk: f.random(32),
        recovery_code: f.random(20),
      };
      this.db.exec({
        sql: 'insert into pending_keys values (1, ?, ?, ?, ?, ?)',
        bind: [
          p.umk,
          p.identity_seed,
          p.exchange_sk,
          p.notify_sk,
          p.recovery_code,
        ],
      });
    }
    const umk = p.umk!;
    const bundle = bundleOf(p);
    const code = wire.recoveryCodeText(bundle.recoveryCode);
    const identity = signKeys(bundle.identitySeed);
    const newExchangePk = exchangePk(bundle.exchangeSk);
    for (const ws of await this.activeWorkspaces()) {
      // `revokeDevice`, the only caller, read each workspace just before.
      if (
        wire.equal(
          ws.state.members.get(this.userHex)!.identityPk,
          identity.publicKey
        )
      )
        continue; // An earlier run did it.
      const proof = sodium.crypto_sign_detached(
        wire.replaceKeysProofInput(
          ws.id,
          old.identityPk,
          identity.publicKey,
          newExchangePk
        ),
        identity.privateKey
      );
      // The key of each epoch, sealed to the new exchange key.
      // The function calculates them after it reads the latest log.
      await this.postControl(ws, () => ({
        type: 'replace-keys',
        fields: {
          identity_pk: identity.publicKey,
          exchange_pk: newExchangePk,
          proof,
          keep: a.device_id,
        }, // Its other certificates are removed.
        wrapped: [...ws.allKeys(old)].map(([epoch, key]) =>
          wrapKey(epoch, a.user_id, key, newExchangePk)
        ),
      }));
    }
    await this.post('account/keys', {
      identity_pk: wire.b64e(identity.publicKey),
      exchange_pk: wire.b64e(newExchangePk),
      notify_pk: wire.b64e(exchangePk(bundle.notifySk)),
      private_bundle: wire.b64e(f.sealBundle(umk, a.user_id, bundle)),
      umk_by_recovery: wire.b64e(
        f.lockUmk('recovery', wire.recoveryKey(code), a.user_id, umk)
      ),
      ...(passwordKey && {
        umk_by_password: wire.b64e(
          f.lockUmk('password', passwordKey, a.user_id, umk)
        ),
      }), // None for an account that has only passkeys.
    });
    this.saveAccount({...a, ...p});
    this.db.exec('delete from pending_keys');
    // The devices of the earners (this device also) rotate each workspace.
    await this.syncAll();
    return code;
  }

  // --- Workspaces ------------------------------------------------------------

  // The workspaces that this device added, by the time of the add.
  // A refresh takes a workspace as gone only if the device had it before the
  // refresh asked for its list.
  private adds = 0;
  private addedAt = new Map<string, number>();

  /**
   * Add a workspace to this device, open it, and sync it.
   *
   * @param id - The id of the workspace.
   * @param kind - The kind of the workspace.
   * @param saved - True to save the copy on this device.
   * @param createHash - The hash of its `create` entry, or null.
   * @param sync - False to not sync it now.
   * @returns The workspace.
   */
  private async addWorkspace(
    id: Bytes,
    kind: string,
    saved: boolean,
    createHash: Bytes | null,
    sync = true
  ): Promise<Workspace> {
    const hex = wire.hex(id);
    this.db.exec({
      sql: 'insert or ignore into workspaces (id, kind, saved, create_hash) values (?, ?, ?, ?)',
      bind: [id, kind, saved ? 1 : 0, createHash],
    });
    this.addedAt.set(hex, ++this.adds);
    this.emit({type: 'workspaces'});
    const ws = await this.open(hex);
    if (sync) await this.sync(hex);
    return ws;
  }

  /**
   * Open a workspace, or get it if it is open.
   *
   * @param hex - The id of the workspace, as hex.
   * @returns The workspace.
   * @throws Error if this device does not have the workspace.
   * @throws Malformed if a column has an incorrect type.
   */
  protected async open(hex: string): Promise<Workspace> {
    // Wait while the copy is replaced, so that no second copy opens
    // (review C.3.5).
    await this.replacing.get(hex);
    let ws = this.workspaces.get(hex);
    if (ws) return ws;
    const row = this.db.selectObject('select * from workspaces where id = ?', [
      wire.fromHex(hex),
    ]);
    if (!row) throw new Fault('no_workspace');
    const db = await this.storage.open(
      `ws-${hex}`,
      !!row.saved,
      WORKSPACE_SCHEMA
    );
    ws = new Workspace(
      wire.fromHex(hex),
      db,
      readers.optBytes(row.create_hash) ?? null
    );
    const id = ws.id;
    ws.pending = (): Pending[] =>
      this.db
        .selectObjects(
          'select * from outbox where workspace_id = ? order by id',
          [id]
        )
        .map(readPending);
    this.workspaces.set(hex, ws);
    return ws;
  }

  /**
   * Open all the workspaces that have the status `ok`.
   *
   * @returns The workspaces.
   */
  private async activeWorkspaces(): Promise<Workspace[]> {
    const rows = this.db.selectObjects(
      "select id from workspaces where status = 'ok'"
    );
    return Promise.all(rows.map(r => this.open(wire.hex(readers.bytes(r.id)))));
  }

  /**
   * List the workspaces on this device, for the page.
   *
   * @returns For each workspace: its id, kind, status, reason, name, main
   *   currency, role and scopes. Also the count of changes that wait, the
   *   sync failure, the count of server problems, the download and the
   *   snapshot notice.
   * @throws Malformed if a column or a field has an incorrect type.
   */
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    const out = [];
    for (const r of this.db.selectObjects(
      'select id, kind, status, reason from workspaces order by rowid'
    )) {
      const hex = wire.hex(readers.bytes(r.id));
      const ws = await this.open(hex);
      const member = ws.state.members.get(this.userHex);
      const own = ws.record();
      out.push({
        id: hex,
        kind: readers.str(r.kind, 'kind'),
        status: readers.str(r.status, 'status'),
        reason: readers.nullable(readers.str)(r.reason, 'reason'),
        name: readers.optStr(own?.name) ?? null,
        // The main currency, after it is set.
        currency: readers.optStr(own?.currency) ?? null,
        role: member?.active ? member.role : null,
        // What this user can write in this workspace.
        scopes: member?.active ? [...rules.scopes(ws.state, this.userHex)] : [],
        pending: Number(
          this.db.selectValue(
            'select count(*) from outbox where workspace_id = ?',
            [readers.bytes(r.id)]
          )
        ),
        syncFailure: this.failures.get(hex) ?? null,
        serverProblems: ws.serverProblems().length,
        // A snapshot that comes in now (7a).
        download: this.downloads.get(hex) ?? null,
        // A difference that a check found (13a).
        snapshotNotice: this.snapshotNotice(ws),
      });
    }
    return out;
  }

  /**
   * Make a new household.
   *
   * @param name - The name of the household.
   * @returns The id of the household, as hex.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async createHousehold(name: string): Promise<string> {
    const me = this.me();
    const id = f.newId();
    const key = f.random(32);
    try {
      await this.post('workspaces', {
        id: uuid(id),
        entries: this.newWorkspaceEntries(me, id, 'household', key),
        wrapped_keys: [wrapKey(0, me.userId, key, me.exchangePk)],
      });
    } catch (e) {
      // No response in time: the server can have made it (review A.13).
      if (!(e instanceof ApiError && e.unknown)) throw e;
      const listed = await this.get('me').then(
        r => readMe(r).workspaces.some(w => w.id === uuid(id)),
        () => false
      );
      if (!listed) throw e;
    }
    const hex = wire.hex(id);
    await this.addWorkspace(id, 'household', true, null);
    await this.write(hex, 'workspace', id, 'create', {name}, false);
    await this.write(
      hex,
      'profile',
      me.userId,
      'create',
      {name: this.account!.username},
      false
    );
    await this.sync(hex); // This sends the two changes together.
    return hex;
  }

  // The account, as the server told it in the last refresh.
  protected lastMe: ServerMe | null = null;
  /**
   * Read the workspace list from the server, and add the new workspaces.
   *
   * A new workspace was made on another device, or the user joined it.
   * The device keeps a workspace that the server does not list now, and marks
   * it "gone". The server can be wrong (for example, after a restore from an
   * old backup). Also, members who left keep what they had.
   *
   * @param given - The account as the server told it, if the caller has it.
   * @param asOf - The count of workspaces that this device added when it asked
   *   for the list. A workspace added after that cannot be in the list yet.
   *   Before this, a household made during a refresh was taken as gone, and
   *   its first changes were refused.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a column has an incorrect type.
   */
  private async refresh(given?: Json, asOf = this.adds): Promise<void> {
    const me = (this.lastMe = readMe(given ?? (await this.get('me'))));
    if (this.lockIfReplaced(me)) return;
    const listed = new Map(
      me.workspaces.map(w => [wire.hex(f.uuidBytes(w.id)), w])
    );
    // A change to the list itself.
    // A status change announces its own workspace.
    let changed = false;
    for (const r of this.db.selectObjects(
      'select id, status, saved from workspaces'
    )) {
      const hex = wire.hex(readers.bytes(r.id));
      const w = listed.get(hex);
      if (!w) {
        if ((this.addedAt.get(hex) ?? 0) > asOf) continue;
        if (r.status !== 'gone') {
          this.setWorkspaceStatus(
            hex,
            'gone',
            'you are no longer a member, or the server lost it'
          );
          this.notify(
            `gone:${hex}:${Date.now()}`,
            'gone',
            readers.bytes(r.id),
            Date.now()
          ); // A leave removes the row first.
        }
        continue;
      }
      if (r.status === 'gone') this.setWorkspaceStatus(hex, 'ok', null);
    }
    for (const [hex, w] of listed) {
      // Let in: new on this device, or a former member who is back in a
      // workspace that this device still holds, with the mark "gone".
      const joining = this.db.selectObject(
        'select invite_id, create_hash from joining where workspace_id = ?',
        [wire.fromHex(hex)]
      );
      this.db.exec({
        sql: 'delete from joining where workspace_id = ?',
        bind: [wire.fromHex(hex)],
      });
      changed ||= this.db.changes() > 0;
      if (
        !this.db.selectValue('select 1 from workspaces where id = ?', [
          wire.fromHex(hex),
        ])
      ) {
        changed = true;
        // Viewers do not keep a saved copy (prompt_enhancement.md, Decisions).
        this.db.exec({
          sql: 'insert into workspaces (id, kind, saved, create_hash) values (?, ?, ?, ?)',
          bind: [
            wire.fromHex(hex),
            w.kind,
            // A custom role starts with no saved copy.
            // The first sync saves the copy if the role writes (review C.2.4).
            rules.writesWith(rules.ROLE_PRESETS.get(w.role) ?? []) ? 1 : 0,
            readers.optBytes(joining?.create_hash) ?? null,
          ],
        });
      }
      if (joining) {
        this.needsProfile.add(hex);
        this.notify(
          `let-in:${hex}:${wire.hex(readers.bytes(joining.invite_id))}`,
          'let-in',
          wire.fromHex(hex),
          Date.now()
        );
      }
    }
    for (const d of me.waiting_devices ?? []) {
      if (d.id !== uuid(this.me().deviceId))
        this.notify(
          `device-waiting:${d.pairing}`,
          'device-waiting',
          null,
          Date.parse(d.since),
          {device: d.id, name: d.name}
        ); // Each time that it waits.
    }
    this.db.exec({
      sql: 'delete from notifications where at < ?',
      bind: [Date.now() - 90 * 86_400_000],
    });
    if (changed) this.emit({type: 'workspaces'});
  }

  /**
   * Lock this device if another device replaced the keys of the account (D7).
   *
   * Then this device must unlock again (with the password, the recovery code
   * or another device). After that, it can read keys sealed to the new keys.
   * A key replacement that this device does itself (`pending_keys`) is not
   * from another device.
   *
   * @param me - The account, as the server tells it.
   * @returns True if this device is locked now.
   */
  private lockIfReplaced(me: ServerMe): boolean {
    const a = this.account!;
    if (this.db.selectValue('select 1 from pending_keys')) return false;
    // The sync of another workspace, at the same time, locked it just now.
    if (!a.umk) return true;
    const mine = this.me();
    if (
      wire.equal(mine.identityPk, wire.b64d(me.identity_pk)) &&
      wire.equal(mine.exchangePk, wire.b64d(me.exchange_pk))
    )
      return false;
    this.saveAccount({...a, ...LOCKED});
    this.setStatus('locked');
    return true;
  }

  /**
   * Remove the local copy of a workspace.
   *
   * The next open starts the copy again, empty.
   *
   * @param hex - The id of the workspace, as hex.
   */
  private discardCopy(hex: string): void {
    this.workspaces.delete(hex);
    this.storage.drop(`ws-${hex}`);
  }

  // The copies that are being replaced now, by workspace.
  private replacing = new Map<string, Promise<void>>();
  /**
   * Replace the copy of a workspace on this device with the bytes of a file
   * that this device made. This is the one place that does it (review C.1.2).
   *
   * The caller holds the lock of the workspace (`sync` or `exclusive`).
   * The kept results of the old copy do not match the new copy, because each
   * opened copy gets new versions (review C.1.1).
   *
   * @param hex - The hex of the workspace.
   * @param saved - True to keep the copy in the private file system.
   * @param bytes - The bytes of the file.
   */
  protected async replaceCopy(
    hex: string,
    saved: boolean,
    bytes: Bytes
  ): Promise<void> {
    const done = (async () => {
      this.workspaces.delete(hex);
      await this.storage.restore(`ws-${hex}`, saved, bytes, WORKSPACE_SCHEMA);
    })();
    this.replacing.set(
      hex,
      done.catch(() => {})
    );
    try {
      await done;
    } finally {
      this.replacing.delete(hex);
    }
  }

  /**
   * Run a job after the jobs of a key that run or wait now, never together
   * with them. `coalesce` can merge a job with a job that waits. This does not.
   *
   * @param key - The key, for example the hex of a workspace.
   * @param run - The job.
   * @returns The result of the job.
   */
  protected exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
    const next = (this.running.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(run);
    this.running.set(
      key,
      next.then(
        () => {},
        () => {}
      )
    );
    return next;
  }

  /**
   * Remove a workspace and all its data from this device.
   *
   * @param hex - The id of the workspace, as hex.
   */
  private dropWorkspace(hex: string): void {
    this.discardCopy(hex);
    for (const k of [`rules:${hex}`, `reminders:${hex}`])
      this.toppedUp.delete(k);
    for (const t of [
      'workspaces',
      'outbox',
      'import_queue',
      'attention',
      'notifications',
      'snapshot_notes',
      'alerts_waiting',
    ])
      this.db.exec({
        sql: `delete from ${t} where ${t === 'workspaces' ? 'id' : 'workspace_id'} = ?`,
        bind: [wire.fromHex(hex)],
      });
    this.emit({type: 'workspaces'});
  }

  // --- Notifications ---------------------------------------------------------
  // Each notification is recorded one time (by key), and kept for 90 days.
  // It is read or unread only on this device. `at` is the time of the event.

  /**
   * Find the sealed alerts for the changes that you send (answers 5b, 10, 15).
   *
   * These members get an alert:
   * - the owner of an account that a spend, a refund or a transfer names (for
   *   a transfer, the owners of the two accounts).
   * - the other earners, when the month's day changes or a month starts early
   *   (1a), and when a draft model goes live (2a).
   * - the two persons of a debt or a settle entry (9a).
   *
   * Each alert is sealed to the notification key of its recipient, and signed
   * with your identity key.
   * Thus, the server learns only that one member alerted another.
   *
   * @param ws - The workspace.
   * @param items - The changes that you send.
   * @returns The recipient and the subject of each alert.
   * @throws Malformed if a field has an incorrect type.
   */
  private alertsFor(
    ws: Workspace,
    items: Pending[]
  ): Array<{to: Bytes; what: wire.AlertWhat}> {
    const ctx = ws.context();
    const out: Array<{to: Bytes; what: wire.AlertWhat}> = [];
    // One alert for each entry. Its edits, sent together, tell it one time.
    const seen = new Set<string>();
    for (const p of items) {
      if (p.entity_type === 'workspace' && p.action === 'update') {
        // The month's day changed, or a month started early.
        // The alert goes to the other earners (1a, PR 4).
        const sent = wire.decode(p.payload);
        if (!('days' in sent) && !('early' in sent)) continue;
        const on = localDay(new Date(p.client_time));
        const action =
          'days' in sent
            ? 'day'
            : wire.fieldsList(sent.early ?? []).some(x => x.on === on)
              ? 'early'
              : 'undo';
        for (const u of this.otherEarners(ws))
          out.push({
            to: wire.fromHex(u),
            what: {
              workspace: ws.id,
              type: 'workspace',
              action,
              entity: ws.id,
            },
          });
        continue;
      }
      if (p.entity_type === 'model' && p.action === 'create') {
        // A draft that became live.
        // The alert goes to the other earners (2a, round 2).
        for (const u of this.otherEarners(ws))
          out.push({
            to: wire.fromHex(u),
            what: {
              workspace: ws.id,
              type: 'model',
              action: 'create',
              entity: p.entity_id,
            },
          });
        continue;
      }
      if (
        DEBT_TYPES.includes(p.entity_type) &&
        !seen.has(wire.hex(p.entity_id))
      ) {
        // To its two persons, but not to you (9a).
        seen.add(wire.hex(p.entity_id));
        const x = ws.entity(p.entity_type, p.entity_id)?.fields ?? {};
        for (const u of [x.paid_by, x.paid_for ?? x.paid_to]) {
          if (u instanceof Uint8Array && wire.hex(u) !== this.userHex)
            out.push({
              to: u,
              what: {
                workspace: ws.id,
                type: p.entity_type,
                action: p.action,
                entity: p.entity_id,
              },
            });
        }
        continue;
      }
      if (
        !MEMBER_ACCOUNT_TYPES.includes(p.entity_type) ||
        seen.has(wire.hex(p.entity_id))
      )
        continue;
      const e = ws.entity(p.entity_type, p.entity_id);
      // An import, or the undo of an import, does not alert a person for each
      // entry.
      if (!e || e.fields.import !== undefined) continue;
      seen.add(wire.hex(p.entity_id));
      const sides =
        p.entity_type === 'transfer'
          ? [e.fields.from, e.fields.to]
          : [e.fields.account];
      const owners = new Set<string>();
      for (const a of sides) {
        const m = ctx.member(readers.bytes(a));
        if (m && wire.hex(m.owner) !== this.userHex)
          owners.add(wire.hex(m.owner)); // Your own: no alert (10c, 23b).
      }
      for (const o of owners)
        out.push({
          to: wire.fromHex(o),
          what: {
            workspace: ws.id,
            type: p.entity_type,
            action: p.action,
            entity: p.entity_id,
          },
        });
    }
    return out;
  }

  /**
   * Write the words of an alert.
   *
   * The recipient writes them from its own copy (review A.7). Examples:
   * "Partner paid ₹340.00 for Cabs from your Credit card".
   * "Partner moved ₹35,000.00 from your Savings to Joint savings".
   *
   * @param ws - The workspace.
   * @param type - The type of the item.
   * @param action - The action.
   * @param x - The fields of the item.
   * @param by - The name of the member who did the change.
   * @returns The words, or null if the item does not name you. Also null for
   *   a type that has no notification text, and for a workspace action that
   *   is not `day`, `early` or `undo`.
   * @throws Malformed if a field has the wrong type.
   */
  private alertText(
    ws: Workspace,
    type: string,
    action: string,
    x: wire.Fields,
    by: string
  ): string | null {
    if (DEBT_TYPES.includes(type))
      return this.debtNews(ws, type, action, x, by);
    if (type === 'workspace') {
      // The month's day (version 23): its newest change, as the copy has it.
      const early = wire.fieldsList(x.early ?? []);
      if (action === 'day')
        return dayText(
          by,
          {days: wire.fieldsList(x.days ?? []).slice(0, -1)},
          {days: x.days}
        );
      if (action === 'early' && early.length)
        return dayText(by, {early: early.slice(0, -1)}, {early});
      return action === 'undo' ? `${by} undid an early start` : null;
    }
    if (type === 'model')
      return modelText(
        by,
        readers.str(x.reason),
        wire.list(x.changed).length,
        monthName(readers.str(x.from), monthDays(ws.record()))
      );
    const ctx = ws.context();
    /**
     * Find your member account.
     *
     * @param a - The id of the account.
     * @returns The member account if you own it, or null if not.
     */
    const mine = (a: unknown) => {
      const m = a instanceof Uint8Array ? ctx.member(a) : null;
      return m && wire.hex(m.owner) === this.userHex ? m : null;
    };
    if (type === 'transfer') {
      const side = mine(x.from) ? 'from' : mine(x.to) ? 'to' : null;
      if (!side) return null;
      const m = mine(x[side])!;
      const n = sideAmount(x, side);
      const other =
        this.accountName(
          ws,
          readers.bytes(x[side === 'from' ? 'to' : 'from'])
        ) ?? undefined;
      return paidFromText({
        by,
        type,
        action,
        yours: yourAccount(m),
        amount: memberAmount(n, m),
        side,
        other,
      });
    }
    const m = mine(x.account);
    if (!m || (type !== 'spend' && type !== 'refund')) return null;
    const head =
      readers.optStr(ws.entity('head', readers.bytes(x.head))?.fields.name) ??
      undefined;
    return paidFromText({
      by,
      type,
      action,
      yours: yourAccount(m),
      amount: memberAmount(readers.num(x.amount), m),
      head,
    });
  }

  /**
   * Write the words for a debt or a settle entry that names you (9a).
   *
   * @param ws - The workspace.
   * @param type - The type of the entry: `debt` or `settle`.
   * @param action - The action.
   * @param x - The fields of the entry.
   * @param by - The name of the member who did the change.
   * @returns The words, or null if the entry does not name you.
   * @throws Malformed if the amount, the currency or the minor has the wrong
   *   type.
   */
  private debtNews(
    ws: Workspace,
    type: string,
    action: string,
    x: wire.Fields,
    by: string
  ): string | null {
    const other = type === 'debt' ? x.paid_for : x.paid_to;
    if (!(x.paid_by instanceof Uint8Array) || !(other instanceof Uint8Array))
      return null;
    const paid = wire.hex(x.paid_by) === this.userHex;
    if (!paid && wire.hex(other) !== this.userHex) return null;
    /**
     * Get the name of a member.
     *
     * @param u - The user id of the member.
     * @returns The name, or "A member" if it has no profile.
     * @throws Malformed if a field has an incorrect type.
     */
    const name = (u: Bytes) =>
      readers.optStr(ws.entity('profile', u)?.fields.name) ?? 'A member'; // The profile stays after the member leaves (7a).
    const amount = formatAmount(
      readers.num(x.amount),
      readers.str(x.currency),
      readers.num(x.minor)
    );
    return debtText({
      by,
      type,
      action,
      amount,
      other: name(paid ? other : x.paid_by),
      you: paid ? 'paid' : 'owe',
    });
  }

  /**
   * Send sealed alerts, after the changes are in the log (15c).
   *
   * If this fails, the alerts are not sent again.
   * Your copy in their books still tells them.
   * Alerts for a repeated occurrence go into the queue with it.
   * They are sent on its day, with IDs from its change.
   * Thus, when you withdraw the occurrence, you also withdraw them (9a).
   *
   * @param ws - The workspace.
   * @param alerts - The alerts.
   * @param at - The time to send them.
   * @param change - The occurrence in the queue that they tell about.
   *   The server removes them with it (review A.24).
   * @returns True if the alerts went, if there are none to send, or if no
   *   recipient has a device that can get them (then nothing goes). False if
   *   they did not go: the caller then removes them and puts them in the queue
   *   again (review A.25).
   * @throws Error if the account is locked.
   */
  protected async sendAlerts(
    ws: Workspace,
    alerts: Array<{to: Bytes; what: wire.AlertWhat}>,
    at = Date.now(),
    change: Bytes | null = null
  ): Promise<boolean> {
    if (!alerts.length) return true;
    const me = this.me();
    const reminders = alerts.flatMap(({to, what}) => {
      const cert = [...ws.state.devices.values()]
        .filter(d => d.userId === wire.hex(to) && !d.revoked)
        .at(-1);
      if (!cert) return [];
      const sealed = f.sealAlert(
        what,
        me.userId,
        to,
        at,
        me.identitySk,
        cert.notifyPk
      );
      return [
        {
          id: change ? alertId(change, to) : uuid(f.random(16)),
          workspace_id: uuid(ws.id),
          recipient: uuid(to),
          sealed: wire.b64e(sealed),
          send_at: at,
          ...(change ? {change_id: uuid(change)} : {}),
        },
      ];
    });
    return (
      !reminders.length ||
      this.post('reminders', {reminders}).then(
        () => true,
        () => false
      )
    );
  }

  /**
   * Open, in this tab, a sealed alert that came to the service worker (15a b).
   *
   * @param sealed - The sealed alert.
   * @returns Its text, or null if it does not pass the checks.
   * @throws Malformed if a field of the alert has the wrong type.
   */
  async openAlert(
    sealed: string
  ): Promise<{title: string; body: string} | null> {
    const a = this.account;
    if (!a?.notify_sk) return null;
    const x = f.openAlert(wire.b64d(sealed), a.notify_sk, a.user_id, (u, w) => {
      const m = this.workspaces
        .get(wire.hex(w))
        ?.state.members.get(wire.hex(u));
      // A member of the workspace that the alert names, now.
      return m?.active ? m.identityPk : null;
    });
    const ws = x && this.workspaces.get(wire.hex(x.workspace));
    if (!x || !ws) return null;
    // Show each alert one time. A replay gets nothing while the alert is
    // valid: 2 days, plus the hour that its time can be ahead (review A.15,
    // C.2.3).
    const hash = wire.blake2b(wire.b64d(sealed));
    this.db.exec({
      sql: 'delete from seen_alerts where at < ?',
      bind: [Date.now() - f.ALERT_MAX_AGE - f.ALERT_AHEAD],
    });
    if (this.db.selectValue('select 1 from seen_alerts where hash = ?', [hash]))
      return null;
    this.db.exec({
      sql: 'insert into seen_alerts (hash, at) values (?, ?)',
      bind: [hash, Date.now()],
    });
    if (x.type === 'remind') {
      // Your own reminder (step 4, part 4): its words from your copy, now.
      // Only from yourself (review A.15).
      if (!wire.equal(x.from, a.user_id)) return null;
      const [kind, due, when] = x.action.split(':');
      const r = this.reminderText(ws, {
        kind,
        due,
        when,
        ref: wire.hex(x.entity),
      });
      return {
        title: readers.optStr(ws.record()?.name) ?? 'Tallybound',
        body: r.text,
      };
    }
    if (x.type === 'snapshot') {
      // Only from a member who can write, as only they check (review A.4).
      const from = wire.hex(x.from);
      if (!rules.writes(ws.state, from)) return null;
      const [seqText, madeText, kind] = x.action.split(':');
      const [seq, madeAt] = [Number(seqText), Number(madeText)];
      const name = readers.optStr(ws.record()?.name) ?? 'Tallybound';
      if (kind === 'log') {
        // The server's log differs from the log that the sender checked
        // (review A.2, 10a).
        this.notify(
          `server-log:${ws.hex}:${seq}:${from}`,
          'server-log',
          ws.id,
          Date.now(),
          {by: from, seq}
        );
        return {
          title: name,
          body: serverLogText(
            name,
            alertName(ws.entity('profile', x.from)?.fields.name)
          ),
        };
      }
      // A snapshot that did not pass the check on the device of another member
      // (Q4 b), or that a check found different (13b). The device names it only
      // when the server lists that snapshot (review A.4).
      const differed = kind === 'differed';
      const device = wire.hex(x.entity);
      if (!(await this.snapshotListed(ws, seq, device))) return null;
      this.notify(
        `snapshot-bad:${ws.hex}:${seq}${differed ? ':differed' : ''}`,
        'snapshot-bad',
        ws.id,
        Date.now(),
        {by: from, device, seq, madeAt: madeAt || null, differed}
      );
      const owner = ws.state.devices.get(device)?.userId;
      const maker = owner
        ? `${alertName(ws.entity('profile', wire.fromHex(owner))?.fields.name)}'s device`
        : null;
      return {
        title: name,
        body: snapshotText(
          name,
          maker,
          madeAt ? shortDay(madeAt) : null,
          differed
        ),
      };
    }
    const by = alertName(ws.entity('profile', x.from)?.fields.name);
    // Use the action from the log, not the action that the sender tells.
    // An action that this device did not read yet gets the general words
    // (review A.15).
    const did =
      ws.lastActionBy(x.type, x.entity, x.from) === x.action ? x.action : null;
    const e = did ? ws.entity(x.type, x.entity) : null;
    const body =
      (e && this.alertText(ws, x.type, did!, e.fields, by)) ??
      `${by} ${did === 'create' ? 'added' : did === 'delete' ? 'deleted' : did === 'restore' ? 'restored' : did ? 'changed' : 'made a change to'} an entry with one of your accounts. Open Tallybound to see which.`;
    return {
      title: readers.optStr(ws.record()?.name) ?? 'Tallybound',
      body,
    };
  }

  /**
   * Record a change that did not count.
   *
   * The change stays for "needs attention".
   * If `key` gives a key, a notification tells about it one time, under that
   * key.
   *
   * @param ws - The workspace.
   * @param a - The change, with the code of its problem.
   * @param key - Gives the key of the notification from the id of the row,
   *   or null for no notification.
   */
  private recordAttention(
    ws: Workspace,
    a: Omit<Attention, 'seq'>,
    key: (id: number) => string | null
  ): void {
    this.db.exec({
      sql: 'insert into attention (workspace_id, code, entity_type, entity_id, action, payload, client_time) values (?, ?, ?, ?, ?, ?, ?)',
      bind: [
        ws.id,
        a.code,
        a.entityType,
        a.entityId,
        a.action,
        a.payload,
        a.clientTime,
      ],
    });
    const k = key(Number(this.db.selectValue('select last_insert_rowid()')));
    if (k)
      this.notify(k, 'didnt-count', ws.id, Date.now(), {
        code: a.code,
        entityType: a.entityType,
        action: a.action,
      });
  }

  /**
   * Add a notification, if no notification has its key.
   *
   * @param key - The key. Thus, each notification is recorded only one time.
   * @param kind - The kind of the notification.
   * @param workspaceId - The id of the workspace, or null.
   * @param at - The time of the event.
   * @param data - The data of the notification.
   * @param read - True to add it as read.
   */
  protected notify(
    key: string,
    kind: string,
    workspaceId: Bytes | null,
    at: number,
    data: NoteData = {},
    read = false
  ): void {
    this.db.exec({
      sql: 'insert or ignore into notifications (key, kind, workspace_id, data, at, read) values (?, ?, ?, ?, ?, ?)',
      bind: [key, kind, workspaceId, JSON.stringify(data), at, read ? 1 : 0],
    });
    if (this.db.changes() > 0) this.emit({type: 'notifications'});
  }

  /**
   * Add notifications for the control entries from the log.
   *
   * A notification tells about a person who joins.
   * A notification tells about a change to the role of this user by another
   * person.
   * A notification tells about the sign-out of another device of this user.
   * There is one entry for each workspace, thus the key is the device.
   *
   * @param ws - The workspace.
   * @param control - The control entries, with their seq.
   * @param after - The last seq that is not new. Entries at or below it get no
   *   notification.
   * @throws Malformed if a field has an incorrect type.
   */
  private noteControl(
    ws: Workspace,
    control: Array<{seq: number; body: wire.Fields}>,
    after: number
  ): void {
    const me = this.userHex;
    for (const {seq, body} of control) {
      if (seq <= after) continue;
      const signer = wire.hex(readers.bytes(body.signer));
      const at = readers.num(body.time);
      if (body.type === 'join' && wire.hex(readers.bytes(body.member)) !== me) {
        const member = wire.hex(readers.bytes(body.member));
        this.notify(`joined:${ws.hex}:${seq}`, 'joined', ws.id, at, {
          member,
          role:
            ws.state.invites.get(wire.hex(readers.bytes(body.invite_id)))
              ?.role ?? null,
        });
      } else if (
        body.type === 'role' &&
        wire.hex(readers.bytes(body.member)) === me &&
        signer !== me
      ) {
        this.notify(`role:${ws.hex}:${seq}`, 'role', ws.id, at, {
          role: readers.str(body.role, 'role'),
          by: signer,
        });
      } else if (body.type === 'revoke-device' && signer === me) {
        const device = wire.hex(readers.bytes(body.device_id));
        if (device === wire.hex(this.me().deviceId)) continue;
        const mine = !!this.db.selectValue(
          'select 1 from revoking where device_id = ?',
          [wire.fromHex(device)]
        ); // This device does it, thus the notification is read.
        this.notify(
          `device-revoked:${device}`,
          'device-revoked',
          null,
          at,
          {
            device,
            name: ws.state.devices.get(device)?.name ?? null,
            lost: body.lost === true,
          },
          mine
        );
      }
    }
  }

  /**
   * List the notifications, the newest first.
   *
   * The names are as this device knows them now.
   * A member has the name that they set for the household.
   * Before they set it, the name is their username, when the device is online.
   * The roles also have their names.
   *
   * @returns The notifications.
   * @throws Malformed if a column has an incorrect type.
   */
  async notifications(): Promise<Notification[]> {
    const rows = this.db.selectObjects(
      'select id, kind, workspace_id, data, at, read from notifications order by at desc, id desc'
    );
    const open = new Map<string, Workspace | null>();
    // For each workspace on this device: the persons that its notifications
    // name.
    const ids = new Map<string, Set<string>>();
    const parsed = [];
    for (const r of rows) {
      const hex = r.workspace_id
        ? wire.hex(readers.bytes(r.workspace_id))
        : null;
      const data = readNote(JSON.parse(readers.str(r.data)));
      // Only households that this device holds.
      // Never a copy of one that it asked to join, but did not get into.
      const held =
        hex &&
        this.db.selectValue('select 1 from workspaces where id = ?', [
          readers.bytes(r.workspace_id),
        ]);
      if (hex && !open.has(hex))
        open.set(hex, held ? await this.open(hex).catch(() => null) : null);
      if (hex && open.get(hex))
        for (const id of [data.member, data.by])
          if (id) ids.set(hex, (ids.get(hex) ?? new Set()).add(id));
      parsed.push({r, hex, data});
    }
    const names = new Map<string, Record<string, {name: string | null}>>();
    for (const [hex, people] of ids)
      names.set(hex, await this.nameMap(hex, open.get(hex)!, people));
    return parsed.map(({r, hex, data: stored}) => {
      const data: Notification = {
        id: readers.num(r.id, 'id'),
        kind: readers.str(r.kind, 'kind'),
        workspaceId: hex,
        at: readers.num(r.at, 'at'),
        read: !!r.read,
        ...stored,
      };
      const ws = hex ? open.get(hex) : null;
      // The kind of the row. The data of a reminder has its own kind.
      const kind = readers.str(r.kind, 'kind');
      if (ws && data.member) {
        data.who = names.get(hex!)![data.member].name;
        // It has a label, because the server can change the username.
        data.whoIsUsername = !ws.entity('profile', wire.fromHex(data.member));
      }
      if (ws && data.by) {
        data.byName = names.get(hex!)![data.by].name;
        // It has a label, as above.
        data.byIsUsername =
          !!data.byName && !ws.entity('profile', wire.fromHex(data.by));
      }
      const entityType = readers.optStr(data.entityType) ?? '';
      if (ws && data.entity && kind !== 'model')
        data.entry = this.entryJson(ws, entityType, wire.fromHex(data.entity));
      if (ws && kind === 'paid-from' && data.entry)
        data.yours = this.yourSide(
          ws,
          entityType,
          wire.fromHex(readers.str(data.entity, 'entity')),
          readers.num(data.seq, 'seq')
        );
      if (ws && kind === 'debt') {
        // As it was at the time of the event, with the names of now.
        const seq = readers.num(data.seq, 'seq');
        const x = ws.fieldsAt(
          entityType,
          wire.fromHex(readers.str(data.entity, 'entity')),
          data.action === 'delete' ? seq - 1 : seq
        ).fields;
        data.text = this.debtNews(
          ws,
          entityType,
          readers.str(data.action, 'action'),
          x,
          data.byName ?? 'Someone'
        );
      }
      if (ws && kind === 'reminder')
        Object.assign(data, this.reminderText(ws, reminderData(data)));
      if (ws && kind === 'model' && entityType === 'workspace') {
        // The month's day (version 23).
        /**
         * Get the fields of the workspace at a seq.
         *
         * @param n - The seq.
         * @returns The fields of the workspace at that seq.
         */
        const at = (n: number) => ws.fieldsAt('workspace', ws.id, n).fields;
        const seq = readers.num(data.seq, 'seq');
        data.text =
          dayText(data.byName ?? 'Someone', at(seq - 1), at(seq)) ??
          `${data.byName ?? 'Someone'} changed the month's day`;
      } else if (ws && kind === 'model')
        data.text = this.alertText(
          ws,
          'model',
          'create',
          ws.entity('model', wire.fromHex(readers.str(data.entity, 'entity')))
            ?.fields ?? {},
          data.byName ?? 'Someone'
        );
      if (ws && kind === 'snapshot-bad')
        data.maker = this.deviceName(ws, readers.str(data.device, 'device'));
      if (ws && data.role) data.roleName = this.roleName(ws, data.role);
      return data;
    });
  }

  /**
   * Count the unread notifications.
   *
   * @returns The count.
   */
  unreadNotifications(): number {
    return Number(
      this.db.selectValue('select count(*) from notifications where read = 0')
    );
  }

  /**
   * Mark one notification as read, or all of them if there is no id.
   *
   * @param id - The id of the notification, or none for all.
   */
  markRead(id?: number): void {
    this.db.exec({
      sql: `update notifications set read = 1 where read = 0${id === undefined ? '' : ' and id = ?'}`,
      bind: id === undefined ? [] : [id],
    });
    if (this.db.changes() > 0) this.emit({type: 'notifications'});
  }

  // --- Sync ------------------------------------------------------------------

  // A `me` that the device just got (at sign-in or unlock) serves the next
  // pass. This is also true for a pass in the queue without it.
  // When the status becomes ready, the worker puts a pass in the queue before
  // the caller gets here.
  private freshMe: Json | null = null;
  /**
   * Sync all the workspaces, in one pass.
   *
   * @param me - The account as the server just returned it (at sign-in or
   *   unlock). Thus, the device does not get it again.
   * @throws The error of the refresh, or the error of the first sync that
   *   failed.
   */
  syncAll(me?: Json): Promise<void> {
    if (me) this.freshMe = me;
    return this.coalesce('all', () => this.syncAllOnce());
  }

  // The pass of `catchUp`, while it runs.
  private catchingUp: Promise<void> | null = null;
  /**
   * Sync all the workspaces when the app opens or wakes.
   *
   * The worker and the page share this one pass. If the caller used
   * `syncAll`, it would put a second pass in the queue after the first.
   *
   * @throws The error of the refresh, or the error of the first sync that
   *   failed.
   */
  catchUp(): Promise<void> {
    return (this.catchingUp ??= this.syncAll().finally(
      () => (this.catchingUp = null)
    ));
  }

  /**
   * Run one pass of the sync for all the workspaces.
   *
   * @throws The error of the refresh, or the error of the first sync that
   *   failed.
   */
  private async syncAllOnce(): Promise<void> {
    // Take it, also if this pass stops here.
    // Thus, a later pass cannot use it when it is old.
    const me = this.freshMe ?? undefined;
    this.freshMe = null;
    if (this.status !== 'ready') return;
    await this.refresh(me);
    if (this.status !== 'ready') return;
    const rows = this.db.selectObjects(
      "select id from workspaces where status = 'ok'"
    );
    // A full sync asks for the join requests too.
    for (const r of rows) this.joinHint.add(wire.hex(readers.bytes(r.id)));
    const results = await Promise.allSettled(
      rows.map(r => this.sync(wire.hex(readers.bytes(r.id))))
    ); // All at the same time.
    const failed = results.find(r => r.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  /**
   * Build the local copy again from the full log ("Verify this workspace").
   *
   * For example, use it after the workspace stopped as unverifiable.
   *
   * @param hex - The id of the workspace, as hex.
   * @returns The status of the workspace after the sync.
   * @throws The error of the sync.
   */
  async reverify(hex: string): Promise<string> {
    this.discardCopy(hex);
    this.setWorkspaceStatus(hex, 'ok', null);
    // Never from a snapshot, because this is the check of a snapshot.
    this.replayAll.add(hex);
    try {
      await this.sync(hex);
    } finally {
      this.replayAll.delete(hex);
    }
    return this.workspaceStatus(hex);
  }

  /**
   * Remove the copy of a workspace from this device.
   *
   * This is for a workspace that is gone, or that cannot be verified.
   *
   * @param hex - The id of the workspace, as hex.
   */
  forgetWorkspace(hex: string): void {
    this.dropWorkspace(hex);
  }

  /**
   * Sync a workspace. An offline device keeps its changes for the next sync
   * (review C.1.7).
   *
   * @param hex - The hex of the workspace.
   * @param topUps - As for `sync`.
   * @throws ApiError if the sync fails for a cause other than offline.
   */
  protected async syncIfOnline(
    hex: string,
    topUps: 'wait' | 'after' = 'wait'
  ): Promise<void> {
    await this.sync(hex, topUps).catch(e => {
      if (!(e instanceof ApiError && e.code === 'offline')) throw e;
    });
  }

  /**
   * Sync a workspace, then do its top-ups.
   *
   * @param hex - The id of the workspace, as hex.
   * @param topUps - "after" for the sync after a save. That sync does not wait
   *   for the top-ups of repeated entries and reminders (review C.4.1).
   * @throws The error of the sync, or of the top-ups if the sync waits.
   */
  async sync(hex: string, topUps: 'wait' | 'after' = 'wait'): Promise<void> {
    await this.coalesce(hex, () =>
      this.noteFailure(hex, () => this.syncOnce(hex))
    );
    if (topUps === 'wait') {
      await this.copyLater(hex);
      await this.topUps(hex);
    } else {
      // A save does not wait for the copies in your books (review C.4.1).
      // The next sync tries them again.
      void this.copyLater(hex).catch(() => {});
      void this.topUps(hex).catch(() => {});
    }
  }

  /**
   * Copy what a household recorded with your accounts into your books, after
   * a sync of the household.
   *
   * @param hex - The id of the workspace, as hex.
   * @throws ApiError if the sync of your books fails for a cause other than
   *   offline.
   */
  private copyLater(hex: string): Promise<void> {
    return this.coalesce(`copy:${hex}`, async () => {
      if (this.status !== 'ready' || this.workspaceStatus(hex) !== 'ok') return;
      const ws = await this.open(hex);
      if (
        ws.state.kind !== 'household' ||
        !rules.isMember(ws.state, this.userHex)
      )
        return;
      await this.copyMoves(ws);
    });
  }

  /**
   * Put the repeated entries in the queue ahead, and make your own reminders.
   *
   * Each of the two top-ups is skipped if nothing that it reads changed since
   * it last ran. It reads the types, the role and the devices of its member,
   * and the hour.
   *
   * @param hex - The id of the workspace, as hex.
   */
  private topUps(hex: string): Promise<void> {
    return this.coalesce(`top:${hex}`, async () => {
      const ws = await this.open(hex);
      if (
        !this.online ||
        this.status !== 'ready' ||
        this.workspaceStatus(hex) !== 'ok' ||
        !rules.isMember(ws.state, this.userHex)
      )
        return;
      const me = ws.state.members.get(this.userHex);
      const at = `${Math.floor(Date.now() / 3_600_000)}|${me?.role}|${ws.state.epoch}|${ws.state.devices.size}|${ws.state.members.size}`;
      /**
       * Make the key of a top-up from the versions of the types that it reads.
       *
       * @param types - The types.
       * @returns The key.
       */
      const of = (types: string[]) =>
        `${at}|${types.map(t => ws.typeVersion(t)).join(',')}`;
      const rulesKey = of([
        'rule',
        'due',
        'account',
        'head',
        'workspace',
        'profile',
        'emi',
      ]); // An EMI that a person records by hand makes its date.
      // The key is kept only when the top-up was complete (review N3).
      if (
        this.toppedUp.get(`rules:${hex}`) !== rulesKey &&
        (await this.topUpRules(ws))
      )
        this.toppedUp.set(`rules:${hex}`, rulesKey);
      const ps = this.personalHex();
      const remindersKey = `${of(['rule', 'due', 'account', 'export', 'workspace', ...ENTRY_TYPES])}|${ps ? (await this.open(ps)).version : ''}|${JSON.stringify(await this.reminderPrefs())}`;
      if (
        this.toppedUp.get(`reminders:${hex}`) !== remindersKey &&
        (await this.topUpReminders(ws))
      )
        this.toppedUp.set(`reminders:${hex}`, remindersKey);
    });
  }

  /**
   * Tell if the device is online.
   *
   * @returns True if the device is online.
   */
  isOnline(): boolean {
    return this.online;
  }

  /**
   * Run a sync, and record a failure for the screens.
   *
   * The engine records a failed sync here, and only here.
   * The next sync that works removes the record.
   * If the device is offline, signed out or revoked, that is not a failure of
   * this workspace.
   *
   * @param hex - The id of the workspace, as hex.
   * @param run - The sync.
   * @throws The error of the sync.
   */
  private async noteFailure(
    hex: string,
    run: () => Promise<void>
  ): Promise<void> {
    try {
      await run();
      if (this.failures.delete(hex)) this.emit({type: 'workspace', id: hex});
    } catch (e) {
      if (!(e instanceof ApiError && (e.code === 'offline' || e.endsSession))) {
        this.failures.set(hex, keepFault(e));
        this.emit({type: 'workspace', id: hex});
      }
      throw e;
    }
  }

  /**
   * Sync a workspace for a live update, if this device does not have all the
   * entries.
   *
   * First, wait until a sync that runs now is done.
   * Then sync only if this device still does not have the entries up to
   * `lastSeq`. Thus, when the app opens, or when the send of this device comes
   * back, there is no more cost.
   *
   * @param hex - The id of the workspace, as hex.
   * @param lastSeq - The last seq on the server.
   * @throws The error of the sync.
   */
  private async syncIfBehind(hex: string, lastSeq: number): Promise<void> {
    await (this.running.get(hex) ?? Promise.resolve()).catch(() => {});
    if ((await this.open(hex)).appliedSeq < lastSeq) await this.sync(hex);
  }

  /**
   * Run a job, with a maximum of one job that runs and one job that waits for
   * each key.
   *
   * Callers share the job that waits. It did not start, thus it sees all that
   * they did before the call (for example, a change in the outbox).
   * Callers never share a job that runs.
   *
   * @param key - The key: a workspace, "all", or a top-up.
   * @param run - The job.
   * @throws The error of the job.
   */
  protected coalesce(key: string, run: () => Promise<void>): Promise<void> {
    const queued = this.waiting.get(key);
    if (queued) return queued;
    const next = (this.running.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        this.waiting.delete(key);
        return run();
      });
    this.waiting.set(key, next);
    this.running.set(key, next);
    return next;
  }

  /**
   * Sync a workspace one time: pull, push, and the steps around them.
   *
   * @param hex - The id of the workspace, as hex.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  private async syncOnce(hex: string): Promise<void> {
    let ws = await this.open(hex);
    if (this.workspaceStatus(hex) !== 'ok') return;
    if (ws.appliedSeq === 0 && !this.replayAll.has(hex))
      ws = await this.fromSnapshot(ws);
    await this.pull(ws);
    if (
      this.status !== 'ready' ||
      this.workspaceStatus(hex) !== 'ok' ||
      !rules.isMember(ws.state, this.userHex)
    )
      return;
    await this.tellSnapshotFaults(ws);
    // Members who cannot write do not keep a saved copy.
    // These are viewers, or a custom role with no scopes, as the server
    // decides for snapshots.
    // The role comes from the verified log, not from the word of the server.
    // On a change, the copy moves.
    const saved = rules.writes(ws.state, this.userHex);
    if (
      saved !==
      !!this.db.selectValue('select saved from workspaces where id = ?', [
        ws.id,
      ])
    ) {
      this.discardCopy(hex);
      this.db.exec({
        sql: 'update workspaces set saved = ? where id = ?',
        bind: [saved ? 1 : 0, ws.id],
      });
      await this.syncOnce(hex);
      return;
    }
    const me = this.me();
    // The certificate of a device must be in the log before its changes count
    // (protocol.md, Control entries).
    // If a key replacement revoked the certificate, sign it again with the new
    // key, after this device has the key (review B.1.2).
    await this.ensureCert(ws);
    if (this.needsProfile.delete(hex) && !ws.entity('profile', me.userId))
      await this.write(
        hex,
        'profile',
        me.userId,
        'create',
        {name: this.account!.username},
        false
      ); // A profile from before stays, if the member is let in again.
    // An error that is not from the server waits until the push is done.
    // Thus, it does not stop a rotation that is due or the push (review
    // B.1.10).
    let later: unknown = null;
    /**
     * Run an earner's step, and keep an error that is not from the server.
     *
     * @param step - The step.
     * @throws ApiError if the session ends.
     */
    const earnerStep = async (step: () => Promise<void>) => {
      try {
        await tolerate(step);
      } catch (e) {
        if (e instanceof ApiError) throw e;
        later ??= e;
      }
    };
    if (rules.isEarner(ws.state, this.userHex)) {
      // The device of another earner can do the same steps at the same time.
      // Thus, a failure here must not delay the changes of this device.
      // The two steps are separate.
      // Thus, a failed admission never delays a rotation that is due.
      if (
        ws.state.kind === 'household' &&
        [...ws.state.invites.values()].some(inviteOpen) &&
        (this.joinHint.delete(hex) ||
          Date.now() - (this.joinAsked.get(hex) ?? 0) >= JOIN_ASK_MS)
      ) {
        this.joinAsked.set(hex, Date.now());
        await earnerStep(() => this.admitWaiting(ws));
      }
      if (ws.state.rotationDue) await earnerStep(() => this.rotate(hex, true));
    }
    await this.push(ws);
    this.snapshotLater(ws);
    this.checkLater(ws);
    if (later) throw later;
  }

  /**
   * Get the status of a workspace on this device.
   *
   * @param hex - The id of the workspace, as hex.
   * @returns The status, or "gone" if this device does not have the workspace.
   * @throws Malformed if a column has an incorrect type.
   */
  protected workspaceStatus(hex: string): string {
    return (
      readers.optStr(
        this.db.selectValue('select status from workspaces where id = ?', [
          wire.fromHex(hex),
        ])
      ) ?? 'gone'
    );
  }

  /**
   * Give the other earners of a workspace, who get its earner alerts.
   *
   * @param ws - The workspace.
   * @returns The ids of the active earners, as hex, without this user.
   */
  protected otherEarners(ws: Workspace): string[] {
    return [...ws.state.members.keys()].filter(
      u => u !== this.userHex && rules.isEarner(ws.state, u)
    );
  }

  /**
   * Set the status of a workspace, and tell the listeners.
   *
   * @param hex - The id of the workspace, as hex.
   * @param status - The new status.
   * @param reason - The cause of the status, or null.
   */
  private setWorkspaceStatus(
    hex: string,
    status: string,
    reason: string | null
  ): void {
    this.db.exec({
      sql: 'update workspaces set status = ?, reason = ? where id = ?',
      bind: [status, reason, wire.fromHex(hex)],
    });
    this.emit({type: 'workspace', id: hex});
  }

  /**
   * Get one page of the log of a workspace.
   *
   * @param ws - The workspace.
   * @param after - The last `seq` that the device has.
   * @param kind - `control` for only the control entries.
   * @returns The page.
   * @throws Malformed if the page has an incorrect type.
   */
  protected async logPage(
    ws: Workspace,
    after: number,
    kind?: 'control'
  ): Promise<ReturnType<typeof readLogPage>> {
    const only = kind ? `kind=${kind}&` : '';
    return readLogPage(
      await this.get(`workspaces/${uuid(ws.id)}/log?${only}after=${after}`)
    );
  }

  /**
   * Get the pages of the log of a workspace, one after the other (review
   * C.2.11).
   *
   * It stops after a page with no entries, or the last page.
   *
   * @param ws - The workspace.
   * @param after - Gives the last `seq` that the caller has, before each page.
   * @param kind - `control` for only the control entries.
   * @returns The pages, one at a time.
   */
  protected async *logPages(
    ws: Workspace,
    after: () => number,
    kind?: 'control'
  ): AsyncGenerator<ReturnType<typeof readLogPage>> {
    for (;;) {
      const page = await this.logPage(ws, after(), kind);
      yield page;
      if (!page.entries.length || !page.more) return;
    }
  }

  /**
   * Read the new log entries of a workspace from the server, and apply them.
   *
   * @param ws - The workspace.
   * @throws ApiError if the device is offline or the server gives an error.
   * @throws Malformed if a column has an incorrect type.
   */
  protected async pull(ws: Workspace): Promise<void> {
    const me = this.me();
    // Notifications count the entries above the end of the first sync of the
    // workspace on this device. Null: this is the first sync.
    const notified = readers.optNum(
      this.db.selectValue('select notified_seq from workspaces where id = ?', [
        ws.id,
      ]),
      'notified_seq'
    );
    const counted = Math.max(
      notified ?? 0,
      ...ws.serverProblems().map(p => p.seq)
    ); // The problems above it are new.
    // The screen reloads one time for each pull, not for each page
    // (review C.4.3).
    let applied = false;
    // The keys of the caller come with each page. They are read after its
    // entries. Thus, a missing key is withheld, not late.
    for await (const page of this.logPages(ws, () => ws.appliedSeq)) {
      ws.offerKeys(page.keys);
      if (!page.entries.length) break;
      try {
        const {attention, control, touched} = ws.apply(page.entries, me);
        for (const a of attention) {
          // A copy is calculated again from the household.
          // Thus, there is nothing to do.
          if (a.entityType === 'moved') continue;
          // An edit in the queue after a refused create: one row is enough.
          if (
            a.code === 'no_such_entity' &&
            !ws.entity(a.entityType, a.entityId)
          )
            continue;
          this.recordAttention(ws, a, () =>
            notified != null && a.seq > notified
              ? `attention:${ws.hex}:${a.seq}`
              : null
          );
        }
        if (notified != null) this.noteControl(ws, control, notified);
        for (const c of touched) {
          const kind =
            c.kind ??
            (c.action === 'delete'
              ? 'entry-deleted'
              : c.action === 'restore'
                ? 'entry-restored'
                : 'entry-changed'); // paid-from: the action tells which.
          if (notified != null && c.seq > notified)
            this.notify(`entry:${ws.hex}:${c.seq}`, kind, ws.id, c.at, {
              entityType: c.type,
              entity: wire.hex(c.id),
              by: wire.hex(c.author),
              seq: c.seq,
              action: c.action,
            });
        }
        this.db.exec({
          sql: 'update workspaces set notified_seq = max(coalesce(notified_seq, 0), ?) where id = ?',
          bind: [ws.appliedSeq, ws.id],
        });
      } catch (e) {
        // If another device replaced the keys (D7), this device unlocks again.
        // If not, someone put a false key there.
        if (
          e instanceof NotSealedToYou &&
          this.lockIfReplaced(readMe(await this.get('me')))
        )
          return;
        if (e instanceof MissingKey)
          this.setWorkspaceStatus(ws.hex, 'unverifiable', keepFault(e));
        else if (e instanceof UpdateApp)
          this.setWorkspaceStatus(ws.hex, 'update_app', keepFault(e));
        else if (e instanceof StopApplying)
          this.setWorkspaceStatus(ws.hex, 'unverifiable', keepFault(e));
        else throw e;
        if (applied) this.emit({type: 'workspace', id: ws.hex});
        return;
      }
      applied = true;
    }
    if (applied) this.emit({type: 'workspace', id: ws.hex});
    if (notified == null)
      this.db.exec({
        sql: 'update workspaces set notified_seq = max(coalesce(notified_seq, 0), ?) where id = ?',
        bind: [ws.appliedSeq, ws.id],
      }); // It started from a snapshot, with nothing after it.
    const found = ws.serverProblems().filter(p => p.seq > counted);
    if (notified != null && found.length)
      this.notify(
        `server-problem:${ws.hex}:${found.at(-1)!.seq}`,
        'server-problem',
        ws.id,
        Date.now(),
        {count: found.length}
      );
    // Sent changes that the log now holds leave the outbox.
    // (This occurs for a send whose response was lost.)
    const left: string[] = [];
    for (const r of this.db.selectObjects(
      'select id, change_id, entity_type from outbox where workspace_id = ?',
      [ws.id]
    )) {
      if (
        ws.db.selectValue('select 1 from changes where change_id = ?', [
          readers.bytes(r.change_id),
        ])
      ) {
        this.db.exec({
          sql: 'delete from outbox where id = ?',
          bind: [readers.num(r.id)],
        });
        left.push(readers.str(r.entity_type));
      }
    }
    // A pull that removes nothing keeps the kept results (review C.4.2).
    if (left.length) ws.forgetUnsent(left);
  }

  /**
   * Send the changes that this device did not send yet.
   *
   * The server can refuse a change. A refused change goes to
   * "needs attention", and the next change uses its device_seq again
   * (protocol.md).
   *
   * @param ws - The workspace.
   * @throws ApiError if a request fails for a cause other than a refusal.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  protected async push(ws: Workspace): Promise<void> {
    const me = this.me();
    // Pull only one time for each batch. If a pull can remove the cause of a
    // refusal, send the batch again after that pull (review A.17).
    let pulled = false;
    for (;;) {
      // Send a maximum of SEND_MAX changes in each request. The server accepts
      // a body of 5 MB or less. An import fills the outbox 500 at a time.
      const items = this.db
        .selectObjects(
          'select * from outbox where workspace_id = ? order by id limit ?',
          [ws.id, SEND_MAX]
        )
        .map(readPending);
      if (!items.length) return this.sendWaitingAlerts(ws);
      let seq = ws.lastDeviceSeq(me.deviceId);
      const entries = items.map(p => ws.change(me, p, ++seq));
      const alerts =
        ws.state.kind === 'household' ? this.alertsFor(ws, items) : [];
      // Keep the alerts with the batch until the log holds it (review A.13).
      if (alerts.length)
        this.db.exec({
          sql: 'insert or replace into alerts_waiting (workspace_id, change_id, data) values (?, ?, ?)',
          bind: [
            ws.id,
            items[0].change_id,
            JSON.stringify(
              alerts.map(a => ({
                to: wire.hex(a.to),
                ...a.what,
                workspace: wire.hex(a.what.workspace),
                entity: wire.hex(a.what.entity),
              }))
            ),
          ],
        });
      try {
        await this.post(`workspaces/${uuid(ws.id)}/log`, {entries});
      } catch (e) {
        if (
          e instanceof ApiError &&
          e.code === 'entry_rejected' &&
          typeof e.data.index === 'number' &&
          items[e.data.index]
        ) {
          const bad = items[e.data.index];
          const reason = readers.optStr(e.data.reason, 'reason');
          if (reason === 'rules_too_old')
            return this.setWorkspaceStatus(
              ws.hex,
              'update_app',
              keepFault(new Fault('rules_too_old'))
            );
          if (!pulled && reason !== undefined && AFTER_PULL.includes(reason)) {
            pulled = true;
            // A key rotation or the changes of a different device got to the
            // log first.
            await this.pull(ws);
            if (
              this.status !== 'ready' ||
              this.workspaceStatus(ws.hex) !== 'ok'
            )
              return;
            // Another device replaced the keys, which revoked this device's
            // certificate. Sign it again before the retry (review B.1.5).
            if (reason === 'device_not_current') await this.ensureCert(ws);
            continue;
          }
          const refused = {
            code: reason ?? 'refused',
            entityType: bad.entity_type,
            entityId: bad.entity_id,
            action: bad.action,
            payload: bad.payload,
            clientTime: bad.client_time,
          };
          // The log never holds a refused change, so a pull never reads it
          // again.
          this.recordAttention(ws, refused, id => `refused:${id}`);
          // Also remove the edits and the delete of the same item that wait
          // behind the refused change. Then "Changes that didn't count" shows
          // one row for that item.
          this.db.exec({
            sql: 'delete from outbox where workspace_id = ? and entity_type = ? and entity_id = ? and id >= ?',
            bind: [ws.id, bad.entity_type, bad.entity_id, bad.id],
          });
          ws.forgetUnsent([bad.entity_type]);
          continue;
        }
        throw e;
      }
      // The server has the batch. Each change leaves the outbox only when the
      // log holds it. Thus a pull that fails does not lose a change.
      await this.pull(ws);
      pulled = false;
      await this.sendWaitingAlerts(ws);
      if (items.length < SEND_MAX) return;
      // A pull that stopped does not read the batch. If the engine sent the
      // next batch, its device_seq would be incorrect, and the server would
      // refuse it. Thus the engine stops here.
      if (
        this.status !== 'ready' ||
        this.workspaceStatus(ws.hex) !== 'ok' ||
        this.db.selectValue('select 1 from outbox where change_id = ?', [
          items[0].change_id,
        ])
      )
        return;
    }
  }

  /**
   * Put the certificate of this device in the log, if the log has none or a
   * key replacement revoked it (review B.1.2, B.1.5).
   *
   * @param ws - The workspace.
   * @throws ApiError if the request fails.
   * @throws Error if the rules refuse the entry.
   */
  private async ensureCert(ws: Workspace): Promise<void> {
    const cert = ws.state.devices.get(wire.hex(this.me().deviceId));
    if (!cert || cert.replaced)
      await this.postControl(ws, () => ({
        type: 'device',
        fields: this.deviceEntryFields(),
      }));
  }

  /**
   * Send the alerts of each batch that the log now holds.
   *
   * The alerts of a batch that is still in the outbox wait. The alerts of a
   * batch that the log does not hold and the outbox does not have go, because
   * the server refused that batch. Alerts that do not go wait for the next
   * sync (review B.1.6).
   *
   * @param ws - The workspace.
   * @throws Malformed if a column has an incorrect type.
   */
  private async sendWaitingAlerts(ws: Workspace): Promise<void> {
    for (const r of this.db.selectObjects(
      'select change_id, data from alerts_waiting where workspace_id = ?',
      [ws.id]
    )) {
      const change = readers.bytes(r.change_id, 'change_id');
      if (
        this.db.selectValue('select 1 from outbox where change_id = ?', [
          change,
        ])
      )
        continue;
      const held = !!ws.db.selectValue(
        "select 1 from changes where change_id = ? and verdict = 'accept'",
        [change]
      );
      const alerts = readers
        .listOf(JSON.parse(readers.str(r.data, 'data')), readers.rec, 'data')
        .map(a => ({
          to: wire.fromHex(readers.str(a.to, 'to')),
          what: {
            workspace: wire.fromHex(readers.str(a.workspace, 'workspace')),
            type: readers.str(a.type, 'type'),
            action: readers.str(a.action, 'action'),
            entity: wire.fromHex(readers.str(a.entity, 'entity')),
          },
        }));
      if (held && !(await this.sendAlerts(ws, alerts))) continue;
      this.db.exec({
        sql: 'delete from alerts_waiting where workspace_id = ? and change_id = ?',
        bind: [ws.id, change],
      });
    }
  }

  // --- Control entries -------------------------------------------------------

  /**
   * Post a control entry to the server, and then pull the workspace.
   *
   * Changes to the members are possible only online. If another earner added
   * an entry just before, sync and sign again.
   *
   * @param ws - The workspace.
   * @param build - Makes the entry, or gives null if there is nothing to do.
   * @throws rules.Invalid if the rules refuse the entry.
   * @throws ApiError if the server refuses the entry.
   */
  private async postControl(
    ws: Workspace,
    build: () => {
      type: string;
      fields: wire.Fields;
      wrapped?: Array<{epoch: number; user_id: string; sealed: string}>;
    } | null
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const built = build();
      if (!built) return; // Nothing to do now (another device did it).
      const {type, fields, wrapped} = built;
      const entry = ws.control(this.me(), type, fields);
      rules.applyControl(
        ws.state,
        wire.b64d(entry.body),
        wire.b64d(entry.signature),
        ws.appliedSeq + 1
      ); // This throws rules.Invalid. Never post what the rules refuse.
      try {
        await this.post(`workspaces/${uuid(ws.id)}/log`, {
          entries: [entry],
          wrapped_keys: wrapped ?? [],
        });
        break;
      } catch (e) {
        if (
          attempt === 0 &&
          e instanceof ApiError &&
          e.data.reason === 'prev_mismatch'
        ) {
          await this.pull(ws);
          continue;
        }
        // No response in time: the log can hold it. Then it is done (review A.13).
        if (e instanceof ApiError && e.unknown) {
          await this.pull(ws).catch(() => {});
          if (
            ws.db.selectValue('select 1 from control where body = ?', [
              wire.b64d(entry.body),
            ])
          )
            return;
        }
        throw e;
      }
    }
    await this.pull(ws);
  }

  /**
   * Open a workspace that you can change now.
   *
   * @param hex - The workspace ID, as hex.
   * @returns The workspace.
   * @throws Error if you cannot change the workspace now.
   */
  protected async ws(hex: string): Promise<Workspace> {
    const ws = await this.open(hex);
    if (this.workspaceStatus(hex) !== 'ok')
      throw new Fault('cannot_change_workspace');
    return ws;
  }

  /**
   * Get the active members of a workspace, with their names, roles and
   * fingerprints.
   *
   * @param hex - The workspace ID, as hex.
   * @returns The members.
   * @throws Malformed if a field has an incorrect type.
   */
  async members(hex: string): Promise<MemberView[]> {
    const ws = await this.open(hex);
    const usernames = new Map<string, string>();
    const unnamed = [...ws.state.members].some(
      ([id, m]) =>
        m.active && !ws.entity('profile', wire.fromHex(id))?.fields.name
    );
    try {
      if (unnamed)
        for (const m of readers.listOf(
          (await this.get(`workspaces/${uuid(ws.id)}/members`)).members,
          readers.rec,
          'members'
        ))
          usernames.set(
            wire.hex(f.uuidBytes(readers.str(m.user_id, 'user_id'))),
            readers.str(m.username, 'username')
          );
    } catch {
      // Offline: the names come only from the workspace.
    }
    const out = [];
    for (const [id, m] of ws.state.members) {
      if (!m.active) continue;
      const shown = readers.optStr(
        ws.entity('profile', wire.fromHex(id))?.fields.name
      );
      out.push({
        userId: id,
        name: shown ?? usernames.get(id) ?? null,
        // A username gets a label, because the server can change usernames.
        nameIsUsername: !shown,
        role: m.role,
        roleName: this.roleName(ws, m.role),
        me: id === this.userHex,
        fingerprint: EngineCore.fingerprint(m.identityPk, m.exchangePk),
      });
    }
    return out;
  }

  /**
   * Get the roles: the presets, then the custom roles of the workspace.
   *
   * Each role has what it lets a member do, and how many members have it.
   *
   * @param hex - The workspace ID, as hex.
   * @returns The roles.
   */
  async roles(hex: string): Promise<RoleSummary[]> {
    const ws = await this.open(hex);
    /**
     * Count the active members that have a role.
     *
     * @param role - The role ID.
     * @returns The number of members.
     */
    const count = (role: string) =>
      [...ws.state.members.values()].filter(m => m.active && m.role === role)
        .length;
    const presets = ['earner', 'spender', 'viewer'].map(id => ({
      id,
      name: id,
      preset: true,
      members: count(id),
    }));
    const custom = [...ws.state.roles].map(([id, r]) => ({
      id,
      name: this.roleName(ws, id),
      preset: false,
      scopes: [...r.scopes],
      members: count(id),
    }));
    return [...presets, ...custom];
  }

  /**
   * Get the name of a role.
   *
   * The name of a preset is its ID. If the app cannot decrypt the name of a
   * custom role, the name is "Custom role".
   *
   * @param ws - The workspace.
   * @param role - The role ID.
   * @returns The name of the role.
   */
  protected roleName(ws: Workspace, role: string): string {
    const custom = ws.state.roles.get(role);
    if (!custom) return role;
    try {
      return f.openRoleNameBox(
        ws.allKeys(this.me()),
        ws.id,
        wire.fromHex(role),
        custom.nameBox
      );
    } catch {
      return 'Custom role';
    }
  }

  /**
   * Make an invite to a workspace.
   *
   * @param hex - The workspace ID, as hex.
   * @param role - The role for the new member.
   * @returns The invite link.
   * @throws ApiError if you must confirm your password first (D6).
   * @throws Error if you cannot change the workspace now.
   */
  async invite(hex: string, role: string): Promise<string> {
    this.requireReauth(); // D6
    const ws = await this.ws(hex);
    const secret = f.random(16);
    const inviteId = f.newId();
    await this.postControl(ws, () => ({
      type: 'invite',
      fields: {
        invite_id: inviteId,
        role,
        expires: Date.now() + INVITE_DAYS * 86400000,
        invite_pk: signKeys(wire.inviteSeed(secret)).publicKey,
      },
    }));
    return f.inviteLink(this.origin, {
      workspaceId: ws.id,
      inviteId,
      secret,
      createHash: ws.state.createHash!,
    });
  }

  /**
   * Cancel an invite.
   *
   * Its link does not work after this, and a request that waits through it
   * cannot get in. There is no D6 check, because this only removes access.
   *
   * @param hex - The workspace ID, as hex.
   * @param inviteId - The invite ID, as hex.
   * @throws Error if you cannot change the workspace now.
   */
  async cancelInvite(hex: string, inviteId: string): Promise<void> {
    const ws = await this.ws(hex);
    await this.postControl(ws, () =>
      ws.state.invites.get(inviteId)?.used === false
        ? {type: 'cancel-invite', fields: {invite_id: wire.fromHex(inviteId)}}
        : null
    );
  }

  /**
   * Check the workspace of an invite link before the invitee asks to join.
   *
   * The control entries of the workspace must start from the `create` that
   * the link names. They must make a valid chain that has this unused invite
   * in it (protocol.md, Inviting someone).
   *
   * @param link - The invite link.
   * @returns The workspace ID as hex, its kind, and the role with its name.
   * @throws Error if the chain is not valid, or if it is not the workspace of
   *   the link.
   * @throws Refused if the invite was used or canceled.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  async checkInvite(link: string): Promise<{
    workspaceId: string;
    kind: string;
    role: string;
    roleName: string;
  }> {
    const l = f.parseInviteLink(link);
    const entries = readers.listOf(
      (
        await this.get(
          `workspaces/${uuid(l.workspaceId)}/invites/${uuid(l.inviteId)}/chain`
        )
      ).entries,
      readServerEntry
    );
    let state: rules.State;
    try {
      state = rules.replayControl(
        entries.map(e => ({
          seq: e.seq,
          body: wire.b64d(e.body),
          signature: wire.b64d(e.signature),
        })),
        {workspaceId: l.workspaceId, createHash: l.createHash}
      );
    } catch (err) {
      if (err instanceof rules.OtherWorkspace)
        throw new Fault('invite_other_workspace', {}, {cause: err});
      throw new Fault('workspace_unverifiable', {}, {cause: err});
    }
    if (!state.createHash) throw new Fault('invite_other_workspace');
    const invite = state.invites.get(wire.hex(l.inviteId));
    if (!invite || invite.used)
      throw new Refused('this invite was used or canceled', 'invite_unusable');
    return {
      workspaceId: wire.hex(l.workspaceId),
      kind: state.kind,
      role: invite.role,
      roleName: state.roles.has(invite.role) ? 'Custom role' : invite.role,
    };
  }

  /**
   * Ask to join the workspace of an invite link, after a check of the
   * workspace.
   *
   * This device records the request in `joining`.
   *
   * @param link - The invite link.
   * @throws Error or Refused if the check of the invite fails (see
   *   `checkInvite`).
   */
  async requestJoin(link: string): Promise<void> {
    await this.checkInvite(link);
    const l = f.parseInviteLink(link);
    const me = this.me();
    const proof = sodium.crypto_sign_detached(
      wire.joinSigningInput(
        l.workspaceId,
        l.inviteId,
        me.userId,
        me.identityPk,
        me.exchangePk
      ),
      signKeys(wire.inviteSeed(l.secret)).privateKey
    );
    await this.post(
      `workspaces/${uuid(l.workspaceId)}/invites/${uuid(l.inviteId)}/request`,
      {proof: wire.b64e(proof)}
    );
    this.db.exec({
      sql: 'insert or replace into joining values (?, ?, ?, ?)',
      bind: [l.workspaceId, l.inviteId, l.createHash, Date.now()],
    });
  }

  /**
   * Forget a request to join, for example after its invite was canceled.
   *
   * Otherwise, the app removes a request only after you get in.
   *
   * @param hex - The workspace ID, as hex.
   */
  forgetJoin(hex: string): void {
    this.db.exec({
      sql: 'delete from joining where workspace_id = ?',
      bind: [wire.fromHex(hex)],
    });
  }

  /**
   * Get your requests that wait for approval ("Waiting for approval").
   *
   * A request that the workspace accepted becomes a workspace at the next
   * sync.
   *
   * @returns The requests, each with its workspace, its times and if it was
   *   canceled.
   * @throws Malformed if a column or a value from the server has an incorrect
   *   type.
   */
  async waitingToJoin(): Promise<JoinRequest[]> {
    const out = [];
    for (const r of this.db.selectObjects('select * from joining')) {
      const ws = readers.bytes(r.workspace_id);
      const s = await this.get(
        `workspaces/${uuid(ws)}/invites/${uuid(readers.bytes(r.invite_id))}/request`
      ).catch(() => null);
      if (s?.status === 'admitted') await this.syncAll();
      else {
        if (s?.status === 'void')
          this.notify(
            `cancelled:${wire.hex(ws)}:${wire.hex(readers.bytes(r.invite_id))}`,
            'cancelled',
            ws,
            Date.now()
          );
        out.push({
          workspaceId: wire.hex(ws),
          requestedAt: readers.num(r.requested_at, 'requested_at'),
          validUntil: readers.optNum(s?.valid_until, 'valid_until') ?? null,
          cancelled: s?.status === 'void',
        });
      }
    }
    return out;
  }

  /**
   * Accept the valid join requests of a workspace (D9).
   *
   * The device of an earner does this, and it does not ask the earner first.
   * The proof shows that the keys came from the link.
   *
   * @param ws - The workspace.
   * @throws The errors that are not a refusal from the rules or the server.
   * @throws Malformed if a value from the server has an incorrect type.
   */
  private async admitWaiting(ws: Workspace): Promise<void> {
    const requests = readers.listOf(
      (await this.get(`workspaces/${uuid(ws.id)}/join-requests`)).requests,
      readers.rec
    );
    for (const r of requests) {
      const inviteId = f.uuidBytes(readers.str(r.invite_id, 'invite_id'));
      const member = f.uuidBytes(readers.str(r.user_id, 'user_id'));
      const identityPk = wire.b64d(readers.str(r.identity_pk, 'identity_pk'));
      const joinerExchangePk = wire.b64d(
        readers.str(r.exchange_pk, 'exchange_pk')
      );
      const proof = wire.b64d(readers.str(r.proof, 'proof'));
      // Do the check at each attempt against the verified log of this device,
      // never against the list of the server. Before a retry, a removal can
      // cancel the invite.
      await this.postControl(ws, () => {
        const invite = ws.state.invites.get(wire.hex(inviteId));
        if (!invite || !inviteOpen(invite)) return null;
        if (
          !wire.verify(
            invite.invitePk,
            wire.joinSigningInput(
              ws.id,
              inviteId,
              member,
              identityPk,
              joinerExchangePk
            ),
            proof
          )
        )
          return null; // The proof is not from the link.
        return {
          type: 'join',
          fields: {
            invite_id: inviteId,
            member,
            identity_pk: identityPk,
            exchange_pk: joinerExchangePk,
            proof,
          },
          wrapped: [...ws.allKeys(this.me())].map(([epoch, key]) =>
            wrapKey(epoch, member, key, joinerExchangePk)
          ),
        };
      }).catch(e => {
        // The app skips a request that the rules or the server do not accept,
        // for example from a person who is a member. The other requests can
        // continue.
        if (
          !(e instanceof rules.Invalid) &&
          !(e instanceof ApiError && e.code === 'entry_rejected')
        )
          throw e;
      });
    }
  }

  /**
   * Get the open invites of a workspace, for Members.
   *
   * Earners see all the open invites. If you stop being an earner, all your
   * open invites are canceled (by the rules, not by this function). The app
   * shows an expired invite only while a person who asked in time waits.
   *
   * @param hex - The workspace ID, as hex.
   * @returns The invites, each with its role, who made it, and when.
   * @throws Malformed if a column or a field has an incorrect type.
   */
  async openInvites(hex: string): Promise<OpenInvite[]> {
    const ws = await this.open(hex);
    const open = rules.isEarner(ws.state, this.userHex)
      ? [...ws.state.invites].filter(([, i]) => inviteOpen(i))
      : [];
    if (!open.length) return [];
    // Who signed the entry of each invite, and when.
    const made = new Map<string, {by: string; at: number}>();
    for (const r of ws.db.selectObjects('select body from control')) {
      const b = wire.decode(readers.bytes(r.body));
      if (b.type === 'invite')
        made.set(wire.hex(readers.bytes(b.invite_id)), {
          by: wire.hex(readers.bytes(b.signer)),
          at: readers.num(b.time, 'time'),
        });
    }
    const requests = await this.get(
      `workspaces/${uuid(ws.id)}/join-requests`
    ).then(
      r => readers.listOf(r.requests, readers.rec),
      () => []
    ); // Offline: the app shows no requests.
    const waiting = new Set<string>(
      requests.map(r =>
        wire.hex(f.uuidBytes(readers.str(r.invite_id, 'invite_id')))
      )
    );
    return open
      .filter(([id, i]) => Date.now() <= i.expires || waiting.has(id))
      .map(([id, i]) => ({
        id,
        role: i.role,
        roleName: this.roleName(ws, i.role),
        by: made.get(id)?.by ?? null,
        madeAt: made.get(id)?.at ?? null,
        expires: i.expires,
        waiting: waiting.has(id),
      }));
  }

  /**
   * Give a member a different role.
   *
   * @param hex - The workspace ID, as hex.
   * @param userId - The user ID of the member, as hex.
   * @param role - The role ID.
   * @throws Error if you cannot change the workspace now.
   */
  async setRole(hex: string, userId: string, role: string): Promise<void> {
    const ws = await this.ws(hex);
    await this.postControl(ws, () => ({
      type: 'role',
      fields: {member: wire.fromHex(userId), role},
    }));
  }

  /**
   * Make a custom role in a workspace.
   *
   * @param hex - The workspace ID, as hex.
   * @param name - The name of the role. The app seals it with the workspace
   *   key.
   * @param scopes - What the role lets a member do.
   * @returns The role ID, as hex.
   * @throws Error if you cannot change the workspace now.
   */
  async defineRole(
    hex: string,
    name: string,
    scopes: string[]
  ): Promise<string> {
    const ws = await this.ws(hex);
    const roleId = f.newId();
    await this.postControl(ws, () => {
      const epoch = ws.state.epoch;
      return {
        type: 'define-role',
        fields: {
          role_id: roleId,
          scopes,
          name_box: f.roleNameBox(
            ws.key(epoch, this.me())!,
            epoch,
            ws.id,
            roleId,
            name
          ),
        },
      };
    });
    return wire.hex(roleId);
  }

  /**
   * Remove a member from a workspace, and then rotate the workspace key.
   *
   * @param hex - The workspace ID, as hex.
   * @param userId - The user ID of the member, as hex.
   * @throws Error if you cannot change the workspace now.
   */
  async removeMember(hex: string, userId: string): Promise<void> {
    const ws = await this.ws(hex);
    await this.postControl(ws, () => ({
      type: 'remove',
      fields: {member: wire.fromHex(userId)},
    }));
    await this.rotate(hex, true);
  }

  /**
   * Leave a workspace, and then remove it from this device.
   *
   * @param hex - The workspace ID, as hex.
   * @throws Error if you cannot change the workspace now.
   */
  async leave(hex: string): Promise<void> {
    const ws = await this.ws(hex);
    // The entry names the last control entry that it saw. Thus pull the new
    // entries first.
    await this.pull(ws);
    // Make a copy of all that the workspace recorded with your accounts,
    // before you cannot see it.
    await this.copyMoves(ws);
    await this.post(`workspaces/${uuid(ws.id)}/log`, {
      entries: [ws.control(this.me(), 'leave', {})],
    });
    this.dropWorkspace(hex);
  }

  /**
   * Rotate the workspace key: make a new key for a new epoch, and seal it to
   * each remaining member (protocol.md, Key rotation).
   *
   * @param hex - The workspace ID, as hex.
   * @param ifDue - `true` to rotate only if a rotation is still due. The
   *   device of another earner can do the rotation just before.
   * @throws Error if you cannot change the workspace now.
   */
  async rotate(hex: string, ifDue = false): Promise<void> {
    const ws = await this.ws(hex);
    const key = f.random(32);
    await this.postControl(ws, () => {
      if (ifDue && !ws.state.rotationDue) return null;
      const epoch = ws.state.epoch + 1;
      const wrapped = [...ws.state.members]
        .filter(([, m]) => m.active)
        .map(([id, m]) => wrapKey(epoch, wire.fromHex(id), key, m.exchangePk));
      return {
        type: 'rotate',
        fields: {epoch, key_commitment: wire.keyCommitment(ws.id, epoch, key)},
        wrapped,
      };
    });
  }

  /**
   * Get the problems of a workspace: its status, the problems with the server,
   * and the notes about snapshots.
   *
   * @param hex - The workspace ID, as hex.
   * @returns The status, the problems with the server, and the snapshot notes.
   */
  workspaceProblems(hex: string): WorkspaceProblems {
    const ws = this.workspaces.get(hex);
    const snapshots = this.db
      .selectObjects(
        'select kind, seq, data, at from snapshot_notes where workspace_id = ? order by at',
        [wire.fromHex(hex)]
      )
      .map(r => {
        const d = readers.rec(JSON.parse(readers.str(r.data)), 'data');
        const str = readers.optStr;
        const num = readers.optNum;
        const [by, name] = [str(d.by, 'by'), str(d.name, 'name')];
        const member =
          by && ws
            ? readers.optStr(
                ws.entity('profile', wire.fromHex(by))?.fields.name
              )
            : undefined;
        return {
          kind: readers.str(r.kind, 'kind'),
          seq: num(d.seq, 'seq') ?? readers.nullable(readers.num)(r.seq, 'seq'),
          at: readers.num(r.at, 'at'),
          why: str(d.why, 'why') ?? null,
          size: num(d.size, 'size') ?? null,
          maker: name ? (member ? `${member}'s ${name}` : name) : null,
        };
      });
    return {
      status: this.workspaceStatus(hex),
      serverProblems: ws?.serverProblems() ?? [],
      snapshots,
    };
  }

  /**
   * Get a record from an open workspace.
   *
   * @param hex - The workspace ID, as hex.
   * @param type - The type of the record.
   * @param id - The record ID, as hex.
   * @returns The record, or null if it is not there.
   */
  entity(hex: string, type: string, id: string): EntityView | null {
    return this.workspaces.get(hex)?.entity(type, wire.fromHex(id)) ?? null;
  }

  // --- Live updates ----------------------------------------------------------

  /**
   * Get the live updates from the server while you can see the app.
   *
   * The server tells "workspace X now ends at seq N", and this device syncs
   * that workspace.
   *
   * @param signal - Stops the stream.
   */
  async live(signal: AbortSignal): Promise<void> {
    await this.call(() =>
      this.api.events(signal, (event, data) => {
        if (event !== 'seq' && event !== 'join') return;
        const hex = wire.hex(
          f.uuidBytes(readers.str(data.workspace_id, 'workspace_id'))
        );
        if (event === 'join') {
          // A join request came: the next sync asks for it (review C.4).
          this.joinHint.add(hex);
          if (this.workspaces.has(hex)) void this.sync(hex).catch(() => {});
          return;
        }
        const last = readers.num(data.last_seq, 'last_seq');
        const ws = this.workspaces.get(hex);
        if (
          !this.db.selectValue('select 1 from workspaces where id = ?', [
            wire.fromHex(hex),
          ])
        )
          // This device does not have this workspace yet.
          void this.syncAll().catch(() => {});
        else if (!ws || last > ws.appliedSeq)
          void this.syncIfBehind(hex, last).catch(() => {});
      })
    );
  }
}
