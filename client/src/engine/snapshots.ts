// Snapshots and the check of a workspace (step 7) (review C.3.3).
import * as wire from '../wire.ts';
import {Fault, keepFault} from '../faults.ts';
import * as rules from '../rules.ts';
import * as f from '../formats.ts';
import {ApiError} from '../api.ts';
import {
  ForeignFile,
  SNAPSHOT_AFTER,
  SNAPSHOT_CHECKS,
  WORKSPACE_SCHEMA,
  type Db,
} from '../storage.ts';
import * as snap from '../snapshot.ts';
import {openKey, StopApplying, Workspace} from '../workspace.ts';
import {RULES_VERSION, contentProblem} from '../content.ts';
import * as readers from '../check.ts';
import {
  APPLY_PART,
  CHECK_EVERY_MS,
  NO_DEVICE,
  Refused,
  digest,
  digestAt,
  digestNow,
  keptAfter,
  logDifference,
  pause,
  quietly,
  readLatest,
  readSnapNote,
  snapshotDevice,
  uuid,
  type Bytes,
  type LogCache,
  type SavedCopy,
} from './shared.ts';
import {EngineCore} from './core.ts';

/**
 * Snapshots and the check of a workspace (step 7).
 */
export abstract class EngineSnapshots extends EngineCore {
  // --- snapshots (step 7) -------------------------------------------------

  /**
   * Start an empty copy from the latest snapshot, if that snapshot is good.
   *
   * An empty copy comes from a new device, or from a viewer who opens the
   * workspace. It starts from the latest snapshot when that snapshot saves
   * enough changes (4a) and passes its checks (5a). If not, the engine
   * replays the log as before. A snapshot that fails its checks gets a note
   * in Status, and each earner gets a notification about it (Q4 b).
   *
   * @param ws - The workspace, with an empty copy.
   * @returns The workspace, opened from the snapshot, or `ws` if the engine
   *   did not use a snapshot.
   * @throws ApiError if the device is offline or the session ended.
   * @throws Malformed if a column has an incorrect type.
   */
  protected async fromSnapshot(ws: Workspace): Promise<Workspace> {
    const row = this.db.selectObject(
      'select saved, notified_seq from workspaces where id = ?',
      [ws.id]
    )!;
    const head = this.lastMe?.workspaces.find(
      w => w.id === uuid(ws.id)
    )?.last_seq;
    // The log is too short for a snapshot, so do not ask the server.
    if (typeof head === 'number' && head < snap.SAVES_AT_LEAST) return ws;
    // The device of a member that was away starts from a snapshot from before
    // it went away, and replays the log after it. Thus it still hears what
    // occurred in that time (review C.4.4).
    const notified =
      row.notified_seq == null ? undefined : readers.num(row.notified_seq);
    const latest = await this.latestSnapshot(ws, notified);
    if (!latest || latest.seq < snap.SAVES_AT_LEAST) return ws;
    if (notified !== undefined && latest.seq > notified) return ws;
    const seen: {maker?: snap.Maker} = {};
    try {
      let shown = 0;
      /**
       * Record the progress of the download, and tell the screens.
       *
       * The screens get a maximum of one event in 250 ms, and always get the
       * last event.
       *
       * @param downloaded - The number of bytes that the device has.
       */
      const progress = (downloaded: number) => {
        this.downloads.set(ws.hex, {got: downloaded, size: latest.size});
        if (Date.now() - shown < 250 && downloaded < latest.size) return;
        shown = Date.now();
        this.emit({type: 'workspace', id: ws.hex});
      };
      const fetched = await this.fetchSnapshot(ws, latest, seen, progress);
      const file = this.storage.bytesOf(fetched.db);
      fetched.db.close();
      // A viewer keeps no copy on disk, whatever the server says (review A.10).
      await this.replaceCopy(
        ws.hex,
        !!row.saved && rules.writes(fetched.now, this.userHex),
        file
      );
      // This device makes its own first snapshot one week from now, as if it
      // made this snapshot (12b).
      this.db.exec({
        sql: 'update workspaces set started_from = ?, started_made_at = ?, started_device = ?, snapshot_at = coalesce(snapshot_at, ?), snapshot_epoch = coalesce(snapshot_epoch, ?) where id = ?',
        bind: [
          latest.seq,
          latest.made_at ?? null,
          snapshotDevice(latest),
          Date.now(),
          latest.epoch,
          ws.id,
        ],
      });
      return await this.open(ws.hex);
    } catch (e) {
      if (e instanceof snap.NotUsed) {
        if (!e.quiet) this.badSnapshot(ws, latest, seen.maker ?? null, e);
        return ws;
      }
      if (
        e instanceof StopApplying ||
        (e instanceof ApiError && e.code !== 'offline' && !e.endsSession)
      )
        return ws; // if there is a problem, the replay tells why
      throw e;
    } finally {
      if (this.downloads.delete(ws.hex))
        this.emit({type: 'workspace', id: ws.hex});
    }
  }

  /**
   * Get what the server says of the latest snapshot.
   *
   * @param ws - The workspace.
   * @param atMost - If given, the newest snapshot at or before this seq.
   * @returns The latest snapshot, or null if there is none. Also null if the
   *   request fails for a cause other than offline.
   * @throws ApiError if the device is offline or the session ended.
   */
  private async latestSnapshot(
    ws: Workspace,
    atMost?: number
  ): Promise<snap.Latest | null> {
    const q = atMost === undefined ? '' : `?at_most=${atMost}`;
    return readLatest(
      await this.get(`workspaces/${uuid(ws.id)}/snapshots${q}`).then(r => {
        // The server says its limit (review C.2.5).
        if (typeof r.max_bytes === 'number' && r.max_bytes > 0)
          this.snapshotLimit = r.max_bytes;
        return r.snapshot;
      }, quietly)
    );
  }

  /**
   * Tell if the server keeps a snapshot at a seq, made by a device.
   *
   * The service worker waits 5 seconds for the text of an alert. Thus the
   * request has 3 seconds.
   *
   * @param ws - The workspace.
   * @param seq - The seq of the snapshot.
   * @param device - The hex of the device that made it.
   * @returns True if the server lists it. False if not, or if no response came.
   */
  protected async snapshotListed(
    ws: Workspace,
    seq: number,
    device: string
  ): Promise<boolean> {
    const listed = this.get(`workspaces/${uuid(ws.id)}/snapshots`).then(
      r =>
        (Array.isArray(r.kept) ? r.kept : []).some(
          k =>
            readers.isRec(k) &&
            k.seq === seq &&
            typeof k.device_id === 'string' &&
            snapshotDevice({device_id: k.device_id}) === device
        ),
      () => false
    );
    return Promise.race([
      listed,
      new Promise<boolean>(r => setTimeout(() => r(false), 3000)),
    ]);
  }

  /**
   * Download the file of the latest snapshot, and check it.
   *
   * The engine checks the file against the control entries before and after
   * the download (5a). It sets `seen.maker` only when the signature of the
   * maker passes. Before that, the server alone can be the cause (review
   * A.3). The file goes into a new database, never as it came (review A.1).
   *
   * @param ws - The workspace.
   * @param latest - The latest snapshot, as the server tells it.
   * @param seen - Gets the maker when the signature of the maker passes.
   * @param progress - Gets the number of bytes that the device has.
   * @returns The new database, in memory, and the state now. The caller
   *   closes the database.
   * @throws NotUsed if the snapshot fails a check.
   * @throws ApiError if a request fails.
   * @throws Malformed if a column has an incorrect type.
   */
  private async fetchSnapshot(
    ws: Workspace,
    latest: snap.Latest,
    seen: {maker?: snap.Maker},
    progress: (got: number) => void = () => {}
  ): Promise<{db: Db; now: rules.State}> {
    const createHash = ws.expectedCreateHash;
    // This device found this file bad before. Do not get it again (review A.7).
    const before = this.db.selectValue(
      "select data from snapshot_notes where workspace_id = ? and seq = ? and kind = 'bad'",
      [ws.id, latest.seq]
    );
    if (
      typeof before === 'string' &&
      readers.rec(JSON.parse(before), 'data').hash === latest.hash
    )
      throw new snap.NotUsed('found_bad_before', {}, true);
    if (latest.size > snap.MAX_BYTES) throw new snap.NotUsed('over_limit');
    const {control, keys} = await this.controlEntries(ws);
    const {at, now} = snap.controlStates(
      control,
      ws.id,
      createHash,
      latest.seq
    );
    const made = snap.checkMaker(latest, at, now);
    const sealedKey = keys.get(latest.epoch);
    if (!sealedKey) throw new snap.NotUsed('no_key_for_it', {}, true);
    const key = openKey(
      ws.id,
      latest.epoch,
      sealedKey,
      now.keyCommitments.get(latest.epoch)!,
      this.me()
    );
    progress(0);
    let sealed: Bytes;
    try {
      sealed = await this.call(() =>
        this.api.download(
          `workspaces/${uuid(ws.id)}/snapshots/${latest.seq}`,
          progress,
          latest.size
        )
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === 'too_large')
        throw new snap.NotUsed('larger_than_said');
      throw e;
    }
    snap.checkSigned(sealed, latest, ws.id, made.signPk);
    seen.maker = made;
    const file = snap.open(sealed, key, ws.id, latest.seq, latest.epoch);
    let db: Db;
    try {
      db = this.storage.adopt(
        file,
        WORKSPACE_SCHEMA,
        SNAPSHOT_CHECKS,
        SNAPSHOT_AFTER
      );
    } catch (e) {
      if (e instanceof ForeignFile)
        throw new snap.NotUsed(e.code, e.data, e.quiet);
      throw e;
    }
    try {
      snap.checkFile(this.readSnapshot(db), latest.seq, control, ws.id, now);
    } catch (e) {
      db.close();
      throw e;
    }
    return {db, now};
  }

  /**
   * Keep a note about a snapshot that did not pass its checks.
   *
   * If the maker is not known, the signature did not pass. Then the server
   * alone can be the cause: the note names no member, and no other earner
   * gets a notification (review A.3).
   *
   * @param ws - The workspace.
   * @param latest - The snapshot, as the server tells it.
   * @param maker - The maker, if its signature passed.
   * @param e - The cause.
   */
  private badSnapshot(
    ws: Workspace,
    latest: snap.Latest,
    maker: snap.Maker | null,
    e: snap.NotUsed
  ): void {
    this.snapshotNote(
      ws,
      'bad',
      latest,
      maker,
      {why: keepFault(e), hash: latest.hash},
      maker ? '' : NO_DEVICE
    );
  }

  /**
   * Keep a note about a snapshot that is "bad" or that "differed".
   *
   * A "bad" snapshot failed its checks (Q4). A snapshot "differed" if it did
   * not agree with the log (13). Status shows the note. Every other earner
   * gets one notification about it. The app shows a difference until the user
   * dismisses it (4a, round 2).
   *
   * @param ws - The workspace.
   * @param kind - "bad" or "differed".
   * @param latest - The snapshot.
   * @param maker - The member who made the snapshot, or null if not known.
   * @param more - More data for the note.
   * @param device - The hex of the device that made the snapshot. If it is
   *   empty, the engine reads the device from `latest`.
   */
  private snapshotNote(
    ws: Workspace,
    kind: 'bad' | 'differed',
    latest: {seq: number; made_at?: number; device_id?: string},
    maker: {userId: string; name: string} | null,
    more: {why?: string; replaced?: boolean; mine?: boolean; hash?: string},
    device = ''
  ): void {
    const data = {
      ...more,
      device: device || snapshotDevice(latest),
      by: maker?.userId ?? null,
      name: maker?.name ?? null,
      madeAt: latest.made_at ?? null,
    };
    // With no device, there is no person to tell.
    this.db.exec({
      sql: 'insert or ignore into snapshot_notes (workspace_id, seq, kind, data, at, told) values (?, ?, ?, ?, ?, ?)',
      bind: [
        ws.id,
        latest.seq,
        kind,
        JSON.stringify(data),
        Date.now(),
        data.device === NO_DEVICE ? 1 : 0,
      ],
    });
    if (kind === 'differed') this.emit({type: 'workspace', id: ws.hex});
  }

  /**
   * Get only the control entries of the log (Q1), and the sealed keys of this
   * member.
   *
   * @param ws - The workspace.
   * @returns The control entries in the sequence of seq, and the sealed keys
   *   by epoch.
   * @throws NotUsed if the server sends the control entries out of sequence.
   * @throws ApiError if a request fails.
   */
  private async controlEntries(ws: Workspace): Promise<{
    control: Array<{seq: number; body: Bytes; signature: Bytes}>;
    keys: Map<number, Bytes>;
  }> {
    const control: Array<{seq: number; body: Bytes; signature: Bytes}> = [];
    let keys: Array<{epoch: number; sealed: string}> = [];
    let after = 0;
    for await (const page of this.logPages(ws, () => after, 'control')) {
      keys = page.keys;
      for (const e of page.entries) {
        if (e.kind !== 'control' || e.seq <= after)
          throw new snap.NotUsed('control_out_of_order');
        control.push({
          seq: e.seq,
          body: wire.b64d(e.body),
          signature: wire.b64d(e.signature),
        });
        after = e.seq;
      }
    }
    return {
      control,
      keys: new Map(keys.map(k => [k.epoch, wire.b64d(k.sealed)])),
    };
  }

  /**
   * Read from the copy of a snapshot the data that `checkFile` uses.
   *
   * @param db - The new database with the data of the snapshot.
   * @returns The data for `checkFile`.
   * @throws Malformed if a column has an incorrect type.
   */
  private readSnapshot(db: Db): Parameters<typeof snap.checkFile>[0] {
    return {
      appliedSeq: Number(
        db.selectValue("select v from meta where k = 'applied_seq'") ?? 0
      ),
      control: db
        .selectObjects('select seq, body, signature from control order by seq')
        .map(r => ({
          seq: readers.num(r.seq, 'seq'),
          body: readers.bytes(r.body, 'body'),
          signature: readers.bytes(r.signature, 'signature'),
        })),
      keys: db.selectObjects('select epoch, key from keys').map(r => ({
        epoch: readers.num(r.epoch, 'epoch'),
        key: readers.bytes(r.key, 'key'),
      })),
    };
  }

  /**
   * Name a device by the name of its member in this workspace, and by its own
   * name.
   *
   * An example is "Partner's Phone".
   *
   * @param ws - The workspace.
   * @param deviceHex - The hex of the device.
   * @returns The name, or null if the workspace does not know the device.
   * @throws Malformed if a field has an incorrect type.
   */
  protected deviceName(ws: Workspace, deviceHex: string): string | null {
    const d = ws.state.devices.get(deviceHex);
    if (!d) return null;
    const who = readers.optStr(
      ws.entity('profile', wire.fromHex(d.userId))?.fields.name
    );
    return who ? `${who}'s ${d.name}` : d.name;
  }

  /**
   * Tell each other earner immediately about each snapshot that this device
   * found wrong (Q4 b, 13b), and about a log of the server that differs from
   * the log that this device checked (review A.2, 10a).
   *
   * If the notification does not go, the engine tries again until it goes.
   *
   * @param ws - The workspace.
   * @throws Malformed if a column has an incorrect type.
   */
  protected async tellSnapshotFaults(ws: Workspace): Promise<void> {
    for (const r of this.db.selectObjects(
      "select seq, kind, data from snapshot_notes where workspace_id = ? and kind in ('bad', 'differed', 'log') and told = 0",
      [ws.id]
    )) {
      const d = readSnapNote(JSON.parse(readers.str(r.data)));
      const what: wire.AlertWhat = {
        workspace: ws.id,
        type: 'snapshot',
        action: `${readers.num(r.seq, 'seq')}:${d.madeAt ?? 0}:${readers.str(r.kind, 'kind')}`,
        entity: wire.fromHex(d.device),
      };
      const to = this.otherEarners(ws);
      if (
        await this.sendAlerts(
          ws,
          to.map(id => ({to: wire.fromHex(id), what}))
        )
      ) {
        this.db.exec({
          sql: 'update snapshot_notes set told = 1 where workspace_id = ? and seq = ? and kind = ?',
          bind: [ws.id, readers.num(r.seq), readers.str(r.kind)],
        });
      }
    }
  }

  // --- the check of a workspace (step 7, PR 2: 6b, 13) --------------------

  /**
   * Check a workspace, for "Check this workspace".
   *
   * The engine replays the full log into a second copy. It compares that
   * copy with the copy on this device. It also compares it with the latest
   * snapshot, brought up to date. If the copy on this device is different,
   * the rebuilt copy replaces it. If the snapshot is different, the app shows
   * it until the user dismisses it. Every other earner also gets a
   * notification about that snapshot (13a, 13b).
   *
   * @param hex - The hex of the workspace.
   * @throws Error if this user is not an earner or a spender.
   */
  checkWorkspace(hex: string): Promise<void> {
    return this.coalesce(`check:${hex}`, () => this.runCheck(hex));
  }

  /**
   * Stop the check of a workspace, if a check runs.
   *
   * @param hex - The hex of the workspace.
   */
  stopCheck(hex: string): void {
    const c = this.checks.get(hex);
    if (c) c.stop = true;
  }

  /**
   * Run the check of a workspace (see `checkWorkspace`).
   *
   * First the engine compares the log of the server with the log that this
   * device checked. If they differ, the server changed the log: the engine
   * keeps this copy, blames no member, and tells the other earners (review
   * A.2, 3b). Only when the logs agree does a different state replace the
   * copy or name a snapshot.
   *
   * @param hex - The hex of the workspace.
   * @throws Error if this user is not an earner or a spender, or if the
   *   server stops the log before its end.
   * @throws Malformed if a column has an incorrect type.
   */
  private async runCheck(hex: string): Promise<void> {
    await this.sync(hex); // to the head of the log
    const ws = await this.ws(hex);
    if (!rules.writes(ws.state, this.userHex))
      throw new Fault('copy_writers_only');
    const c = {done: 0, total: ws.appliedSeq, stop: false};
    this.checks.set(hex, c);
    this.emit({type: 'workspace', id: hex});
    // The check owns these copies and closes them (review C.1.3).
    let rebuilt: Workspace | null = null;
    let theirs: Workspace | null = null;
    // The pages of the log stay in memory for the replays after the first.
    const log: LogCache = {entries: [], keys: []};
    try {
      rebuilt = await this.replayInto(
        this.storage.scratch(WORKSPACE_SCHEMA),
        ws,
        () => ws.appliedSeq,
        done => {
          c.done = done;
          c.total = Math.max(ws.appliedSeq, done);
          // Only Backups shows the progress (review C.4.3).
          this.emit({type: 'check', id: hex});
        },
        undefined,
        log
      );
      if (!rebuilt) return; // stopped
      const latest = await this.latestSnapshot(ws);
      const seen: {maker?: snap.Maker} = {};
      let bad: snap.NotUsed | null = null;
      if (latest && latest.seq <= rebuilt.appliedSeq) {
        try {
          const at = rebuilt.appliedSeq;
          const fetched = await this.fetchSnapshot(ws, latest, seen);
          theirs = await this.replayInto(
            fetched.db,
            ws,
            () => at,
            () => {},
            undefined,
            log
          );
          if (!theirs) return; // stopped
        } catch (e) {
          if (!(e instanceof snap.NotUsed)) throw e;
          if (!e.quiet) bad = e;
        }
      }
      // Compare the copies at the same seq. First compare the latest snapshot,
      // brought up to date. Then compare the copy on this device, which can
      // be at a later seq.
      const theirsDiffer =
        !!theirs &&
        theirs.appliedSeq === rebuilt.appliedSeq &&
        (await digest(theirs.db)) !== (await digestAt(rebuilt));
      theirs?.db.close();
      theirs = null;
      // A sync can move this copy while the hash of the rebuilt copy is made.
      // Then the rebuilt copy catches up again.
      let rebuiltHash = '';
      do {
        while (rebuilt.appliedSeq < ws.appliedSeq)
          if (
            !(await this.replayInto(
              rebuilt.db,
              ws,
              () => ws.appliedSeq,
              () => {},
              rebuilt,
              log
            ))
          )
            return;
        rebuiltHash = await digestAt(rebuilt);
      } while (rebuilt.appliedSeq < ws.appliedSeq);
      const off = logDifference(ws.db, rebuilt.db, ws.appliedSeq);
      if (off !== null) {
        // The server's log is not the log that this device checked.
        this.db.exec({
          sql: "insert or ignore into snapshot_notes (workspace_id, seq, kind, data, at) values (?, ?, 'log', ?, ?)",
          bind: [
            ws.id,
            off,
            JSON.stringify({device: wire.hex(this.me().deviceId)}),
            Date.now(),
          ],
        });
        this.setChecked(ws, 'log_differed');
        this.latestKept.delete(hex);
        await this.tellSnapshotFaults(ws);
        return;
      }
      if (bad && latest) this.badSnapshot(ws, latest, seen.maker ?? null, bad);
      const mineDiffers = digestNow(ws.db) !== rebuiltHash;
      const row = this.db.selectObject(
        'select saved, started_from, started_made_at, started_device from workspaces where id = ?',
        [ws.id]
      )!;
      const from = readers.nullable(readers.num)(row.started_from);
      if (theirsDiffer)
        this.snapshotNote(ws, 'differed', latest!, seen.maker ?? null, {
          replaced: true,
          mine: mineDiffers && from === latest!.seq,
        });
      if (mineDiffers) {
        // Put the cause on the snapshot that this copy started from, if there
        // is one. If there is none, there is no person to tell.
        if (from && !(theirsDiffer && from === latest!.seq)) {
          const device = readers.optStr(row.started_device) ?? NO_DEVICE;
          const d = ws.state.devices.get(device);
          this.snapshotNote(
            ws,
            'differed',
            {
              seq: from,
              made_at: readers.optNum(row.started_made_at) ?? undefined,
            },
            d ? {userId: d.userId, name: d.name} : null,
            {mine: true},
            device
          );
        } else if (!from) {
          // A second difference shows again, also after a dismiss (review
          // C.1.5).
          this.db.exec({
            sql: "insert or replace into snapshot_notes (workspace_id, seq, kind, data, at, told) values (?, 0, 'differed', ?, ?, 1)",
            bind: [
              ws.id,
              JSON.stringify({mine: true, device: NO_DEVICE}),
              Date.now(),
            ],
          });
        }
        const bytes = this.storage.bytesOf(rebuilt.db);
        rebuilt.db.close();
        rebuilt = null;
        // No sync uses the old copy while it is replaced (review C.1.2).
        await this.exclusive(hex, async () => {
          await this.replaceCopy(hex, !!row.saved, bytes);
          this.db.exec({
            sql: 'update workspaces set started_from = null, started_made_at = null, started_device = null where id = ?',
            bind: [ws.id],
          });
        });
        await this.open(hex);
      }
      this.setChecked(ws, mineDiffers || theirsDiffer ? 'differed' : 'matched');
      // The sync gives the keys of this member to the rebuilt copy.
      if (mineDiffers) await this.sync(hex);
      // Make a new snapshot, so that new devices do not start from the
      // snapshot that differed.
      if (theirsDiffer) await this.makeSnapshot(hex, true).catch(() => {});
      this.latestKept.delete(hex);
      await this.tellSnapshotFaults(await this.open(hex));
    } finally {
      theirs?.db.close();
      rebuilt?.db.close();
      this.checks.delete(hex);
      this.emit({type: 'workspace', id: hex});
    }
  }

  /**
   * Record when a check ended, and its result.
   *
   * @param ws - The workspace.
   * @param result - "matched", "differed" or "log_differed".
   */
  private setChecked(ws: Workspace, result: string): void {
    this.db.exec({
      sql: 'update workspaces set checked_at = ?, check_result = ? where id = ?',
      bind: [Date.now(), result, ws.id],
    });
  }

  /**
   * Apply the log to `db` up to `until()`, as a Workspace that is not the one
   * that this device uses.
   *
   * If the job stops, the function closes the copy.
   *
   * @param db - A new copy, or the copy of a snapshot.
   * @param ws - The workspace that this device uses.
   * @param until - Gives the last seq to apply.
   * @param progress - Gets the seq that the copy applied.
   * @param onto - A Workspace that the engine made before. If there is one,
   *   the engine continues with it.
   * @param log - The pages of the log that the check got before. The function
   *   adds the pages that it gets.
   * @returns The Workspace, or null if the check stopped.
   * @throws Error if a page of the log brings no entry before `until()`
   *   (review A.8). The function closes the copy first.
   * @throws ApiError if a request fails. The function closes the copy first.
   * @throws Malformed if a column has an incorrect type.
   */
  private async replayInto(
    db: Db,
    ws: Workspace,
    until: () => number,
    progress: (done: number) => void,
    onto?: Workspace,
    log: LogCache = {entries: [], keys: []}
  ): Promise<Workspace | null> {
    const createHash = ws.expectedCreateHash;
    let copy: Workspace | null = null;
    try {
      copy = onto ?? new Workspace(ws.id, db, createHash);
      const me = this.me();
      while (copy.appliedSeq < until()) {
        if (this.checks.get(ws.hex)?.stop) {
          copy.db.close();
          return null;
        }
        const after = copy.appliedSeq;
        let entries = keptAfter(log, after, until());
        if (entries.length) copy.offerKeys(log.keys);
        else {
          const page = await this.logPage(ws, after);
          log.keys.push(...page.keys);
          if (page.entries[0]?.seq === (log.entries.at(-1)?.seq ?? 0) + 1)
            log.entries.push(...page.entries);
          copy.offerKeys(page.keys);
          entries = page.entries.filter(e => e.seq <= until());
        }
        // A page that makes no progress would repeat for ever.
        if (!entries.length) throw new Fault('log_stopped_early');
        // Small parts let the calls of the screens run between them (review
        // C.4.3).
        for (let i = 0; i < entries.length; i += APPLY_PART) {
          if (this.checks.get(ws.hex)?.stop) {
            copy.db.close();
            return null;
          }
          copy.apply(entries.slice(i, i + APPLY_PART), me);
          progress(copy.appliedSeq);
          await pause();
        }
      }
      return copy;
    } catch (e) {
      db.close();
      throw e;
    }
  }

  /**
   * Start a check of the workspace in the background, if a check is due.
   *
   * A check runs one time each month on the device of an earner, after a
   * sync. It runs only when the log is long enough to have snapshots (6b).
   * The first check comes one month after this device got its copy.
   *
   * @param ws - The workspace.
   * @throws Malformed if a column has an incorrect type.
   */
  protected checkLater(ws: Workspace): void {
    if (
      !rules.isEarner(ws.state, this.userHex) ||
      ws.appliedSeq < snap.SAVES_AT_LEAST ||
      this.checks.has(ws.hex)
    )
      return;
    const at = readers.optNum(
      this.db.selectValue('select checked_at from workspaces where id = ?', [
        ws.id,
      ]),
      'checked_at'
    );
    if (at == null) {
      this.db.exec({
        sql: 'update workspaces set checked_at = ? where id = ?',
        bind: [Date.now(), ws.id],
      });
      return;
    }
    if (Date.now() - at < CHECK_EVERY_MS || this.checkWaits.has(ws.hex)) return;
    // The check waits until the user did not save for a time, and does not
    // run when the device saves data (review C.4.3). A later sync tries again.
    const nav: unknown = globalThis.navigator;
    const net = readers.isRec(nav) ? nav.connection : undefined;
    if (
      readers.isRec(net) &&
      (net.saveData === true || net.type === 'cellular')
    )
      return;
    this.checkWaits.add(ws.hex);
    const idle = this.checkIdleMs;
    this.snapshotting = this.snapshotting
      .then(() => new Promise(r => setTimeout(r, idle)))
      .then(() => {
        this.checkWaits.delete(ws.hex);
        // A save in the wait moves the check to a later sync.
        return idle && Date.now() - this.savedAt < idle
          ? undefined
          : this.checkWorkspace(ws.hex);
      })
      .catch(() => {});
  }

  /**
   * Get the data for the "Saved copy" section of Backups (7a).
   *
   * The data tells about the latest snapshot on the server. It tells where the
   * copy on this device started, and it tells about the last check.
   *
   * @param hex - The hex of the workspace.
   * @returns The data for the section.
   * @throws Malformed if a column has an incorrect type.
   */
  async savedCopy(hex: string): Promise<SavedCopy> {
    const ws = await this.open(hex);
    let kept = this.latestKept.get(hex);
    if (this.online && (!kept || Date.now() - kept.at > 30_000))
      this.latestKept.set(
        hex,
        (kept = {
          at: Date.now(),
          latest: await this.latestSnapshot(ws).catch(() => null),
        })
      );
    const latest = kept?.latest ?? null;
    const row: Record<string, unknown> =
      this.db.selectObject(
        'select started_from, started_made_at, checked_at, check_result from workspaces where id = ?',
        [ws.id]
      ) ?? {};
    const num = readers.optNum;
    const startedFrom = num(row.started_from, 'started_from');
    const checkResult = readers.optStr(row.check_result, 'check_result');
    const c = this.checks.get(hex);
    return {
      latest: latest
        ? {
            seq: latest.seq,
            madeAt: latest.made_at ?? null,
            maker: this.deviceName(ws, snapshotDevice(latest)),
          }
        : null,
      unknown: !kept, // offline, and the server did not get a request yet
      startedFrom: startedFrom
        ? {
            seq: startedFrom,
            madeAt: num(row.started_made_at, 'started_made_at') ?? null,
          }
        : null,
      checked:
        rules.writes(ws.state, this.userHex) && checkResult
          ? {at: num(row.checked_at, 'checked_at') ?? null, result: checkResult}
          : null,
      checking: c ? {done: c.done, total: c.total} : null,
      mayCheck: rules.writes(ws.state, this.userHex),
      monthly: rules.isEarner(ws.state, this.userHex),
    };
  }

  /**
   * Dismiss the difference that the app shows at the top of each screen
   * (4a, round 2).
   *
   * The app shows the difference until the user dismisses it.
   *
   * @param hex - The hex of the workspace.
   */
  dismissSnapshotNotice(hex: string): void {
    this.db.exec({
      sql: "update snapshot_notes set dismissed = 1 where workspace_id = ? and kind = 'differed'",
      bind: [wire.fromHex(hex)],
    });
    this.emit({type: 'workspace', id: hex});
  }

  /**
   * Get the latest snapshot that differed and that the user did not dismiss.
   *
   * @param ws - The workspace.
   * @returns The snapshot for the notice, or null if there is none.
   * @throws Malformed if a column has an incorrect type.
   */
  protected snapshotNotice(ws: Workspace): {
    seq: number;
    madeAt: number | null;
    maker: string | null;
    mine: boolean;
    replaced: boolean;
  } | null {
    const r = this.db.selectObject(
      "select seq, data from snapshot_notes where workspace_id = ? and kind = 'differed' and dismissed = 0 order by at desc limit 1",
      [ws.id]
    );
    if (!r) return null;
    const d = readSnapNote(JSON.parse(readers.str(r.data)));
    return {
      seq: readers.num(r.seq, 'seq'),
      madeAt: d.madeAt ?? null,
      maker: this.deviceName(ws, d.device) ?? d.name ?? null,
      mine: !!d.mine,
      replaced: !!d.replaced,
    };
  }

  /**
   * Tell if this device must make its own snapshot now.
   *
   * The device makes a snapshot after a sync that worked. It makes one each
   * week, or when the epoch changed since the last one (Q2, 11b, 12b). It
   * does not make one before the log holds enough changes for the engine to
   * use a snapshot (4a).
   *
   * @param ws - The workspace.
   * @returns True if a snapshot is due.
   * @throws Malformed if a column has an incorrect type.
   */
  private snapshotDue(ws: Workspace): boolean {
    if (
      this.workspaceStatus(ws.hex) !== 'ok' ||
      !rules.writes(ws.state, this.userHex) ||
      ws.appliedSeq < snap.SAVES_AT_LEAST
    )
      return false;
    const r = this.db.selectObject(
      'select snapshot_at, snapshot_epoch from workspaces where id = ?',
      [ws.id]
    );
    return (
      r?.snapshot_at == null ||
      Date.now() - readers.num(r.snapshot_at) >= snap.EVERY_MS ||
      r.snapshot_epoch !== ws.state.epoch
    );
  }

  /**
   * Make a snapshot of this device in the background, if one is due.
   *
   * The device makes one snapshot at a time. If it fails, the device tries
   * again after the next sync, and does not tell the user.
   *
   * @param ws - The workspace.
   */
  protected snapshotLater(ws: Workspace): void {
    if (this.snapshotQueued.has(ws.hex) || !this.snapshotDue(ws)) return;
    this.snapshotQueued.add(ws.hex);
    this.snapshotting = this.snapshotting
      .then(() => this.makeSnapshot(ws.hex))
      .catch(() => {})
      .finally(() => this.snapshotQueued.delete(ws.hex));
  }

  /**
   * Make a snapshot of the workspace, and send it to the server.
   *
   * @param hex - The hex of the workspace.
   * @param force - True to make a snapshot also when it is not due.
   * @throws ApiError if the upload fails.
   */
  private async makeSnapshot(hex: string, force = false): Promise<void> {
    const ws = await this.open(hex);
    if (this.status !== 'ready' || (!force && !this.snapshotDue(ws))) return;
    const me = this.me();
    const {appliedSeq: seq} = ws;
    const epoch = ws.state.epoch;
    const key = ws.key(epoch, me);
    if (!key) return;
    /**
     * Record the time and the epoch of the last snapshot of this device.
     *
     * @param at - The time of the snapshot.
     */
    const done = (at = Date.now()) =>
      void this.db.exec({
        sql: 'update workspaces set snapshot_at = ?, snapshot_epoch = ? where id = ?',
        bind: [at, epoch, ws.id],
      });
    // If another device sent a snapshot in the last week, this device does
    // not send one too (review C.4.6).
    if (!force) {
      const latest = await this.latestSnapshot(ws);
      const madeAt = latest?.made_at;
      if (
        latest?.epoch === epoch &&
        typeof madeAt === 'number' &&
        Date.now() - madeAt < snap.EVERY_MS
      ) {
        done(madeAt);
        return;
      }
    }
    const bytes = this.storage.bytesOf(ws.db);
    const limit = Math.min(snap.MAX_BYTES, this.snapshotLimit);
    /**
     * Keep one note that the copy is too large, and try again in one week (Q3).
     *
     * @param size - The size of the sealed copy.
     */
    const tooBig = (size: number) => {
      this.db.exec({
        sql: "insert or replace into snapshot_notes (workspace_id, seq, kind, data, at, told) values (?, 0, 'too_big', ?, ?, 1)",
        bind: [ws.id, JSON.stringify({size, seq}), Date.now()],
      });
      done();
    };
    // Do not seal a copy that is too large (review C.4.11).
    const sealed =
      bytes.length > limit ? bytes : snap.seal(bytes, key, ws.id, seq, epoch);
    if (sealed.length > limit) {
      tooBig(sealed.length);
      return;
    }
    const signature = snap.signature(
      sealed,
      me.deviceSignSk,
      ws.id,
      seq,
      epoch
    );
    try {
      await this.call(() =>
        this.api.upload(`workspaces/${uuid(ws.id)}/snapshots`, sealed, {
          'X-Tallybound-Seq': String(seq),
          'X-Tallybound-Epoch': String(epoch),
          'X-Tallybound-Device': uuid(me.deviceId),
          'X-Tallybound-Signature': wire.b64e(signature),
        })
      );
    } catch (e) {
      // The server's limit is lower than this copy (review C.2.5).
      if (e instanceof ApiError && e.code === 'too_big') {
        tooBig(sealed.length);
        return;
      }
      // The server has a snapshot at this seq or a later one: wait a week.
      if (!(e instanceof ApiError && e.code === 'stale_snapshot')) throw e;
    }
    this.db.exec({
      sql: "delete from snapshot_notes where workspace_id = ? and kind = 'too_big'",
      bind: [ws.id],
    });
    done();
  }

  /**
   * Record a change to the record of a workspace: a create the first time,
   * then an update (review C.1.7).
   *
   * @param hex - The hex of the workspace.
   * @param ws - The workspace.
   * @param fields - The fields of the change.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  protected writeRecord(
    hex: string,
    ws: Workspace,
    fields: wire.Fields
  ): Promise<void> {
    return this.write(
      hex,
      'workspace',
      ws.id,
      ws.existing('workspace', ws.id).exists ? 'update' : 'create',
      fields
    );
  }

  /**
   * Record a change.
   *
   * The next sync sends the change, so this works offline
   * (protocol.md, Data changes).
   *
   * @param hex - The hex of the workspace.
   * @param entityType - The type of the item.
   * @param entityId - The ID of the item.
   * @param action - What the change does to the item.
   * @param fields - The fields of the change.
   * @param sync - True to sync after the change.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   * @throws ApiError if the sync fails for a cause other than offline.
   */
  async write(
    hex: string,
    entityType: string,
    entityId: Bytes,
    action: 'create' | 'update' | 'delete' | 'restore',
    fields: wire.Fields,
    sync = true
  ): Promise<void> {
    // Do not record a change on a workspace that is gone or that the engine
    // cannot verify. The engine cannot send a change on such a workspace.
    const ws = await this.ws(hex);
    this.me(); // the device must be unlocked
    this.toOutbox(ws, entityType, entityId, action, fields);
    this.savedAt = Date.now();
    this.emit({type: 'workspace', id: hex});
    if (sync) await this.syncIfOnline(hex, 'after');
  }

  /**
   * Check a change, and put it in the outbox.
   *
   * @param ws - The workspace.
   * @param entityType - The type of the item.
   * @param entityId - The ID of the item.
   * @param action - What the change does to the item.
   * @param fields - The fields of the change.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  protected toOutbox(
    ws: Workspace,
    entityType: string,
    entityId: Bytes,
    action: string,
    fields: wire.Fields
  ): void {
    if (
      !rules.mayWrite(
        ws.state,
        this.userHex,
        entityType,
        wire.hex(entityId),
        action
      )
    )
      throw new Refused('your role does not let you do this', 'not_allowed');
    const problem = contentProblem(
      ws.hex,
      entityType,
      wire.hex(entityId),
      action,
      fields,
      ws.existing(entityType, entityId),
      RULES_VERSION,
      ws.context(this.account!.user_id)
    );
    if (problem)
      throw new Refused(`that change is not valid (${problem})`, problem);
    const row = {
      change_id: f.newChangeId(),
      entity_type: entityType,
      entity_id: entityId,
      action,
      payload: wire.encode(fields),
      seen_seq: ws.appliedSeq,
      epoch: ws.state.epoch,
      client_time: Date.now(),
    };
    this.db.exec({
      sql: 'insert into outbox (workspace_id, change_id, entity_type, entity_id, action, payload, seen_seq, epoch, client_time) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      bind: [
        ws.id,
        row.change_id,
        row.entity_type,
        row.entity_id,
        row.action,
        row.payload,
        row.seen_seq,
        row.epoch,
        row.client_time,
      ],
    });
    ws.addUnsent({
      id: Number(this.db.selectValue('select last_insert_rowid()')),
      ...row,
    });
  }

  /**
   * Change the name of a workspace.
   *
   * @param hex - The hex of the workspace.
   * @param name - The new name.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  renameWorkspace(hex: string, name: string): Promise<void> {
    return this.write(hex, 'workspace', wire.fromHex(hex), 'update', {name});
  }

  /**
   * Change the name that this user shows in a workspace.
   *
   * @param hex - The hex of the workspace.
   * @param name - The new name.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  setDisplayName(hex: string, name: string): Promise<void> {
    return this.write(hex, 'profile', this.account!.user_id, 'update', {name});
  }
}
