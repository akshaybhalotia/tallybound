// The month's day, models and drafts, analytics, tags and views, the console, exports and the projection (review C.3.3).
import * as wire from '../wire.ts';
import {monthYear} from '../dates.ts';
import * as rules from '../rules.ts';
import * as f from '../formats.ts';
import {ApiError} from '../api.ts';
import {Workspace} from '../workspace.ts';
import {
  ENTRY_TYPES,
  MY_EXPORTS_MAX,
  HOME_KIND,
  LOAN_TYPES,
  LONG_KINDS,
  PLAN_EMPTY,
  RULES_VERSION,
  SHARES,
  SQL_PATH,
  canHold,
  effects,
  emiInterest,
  emiPaid,
  headEffects,
  heldEffects,
  memberAccountClosed,
  owes,
} from '../content.ts';
import {clip, NAME_MAX} from '../limits.ts';
import {headHeld, into} from '../holdings.ts';
import {formatAmount, minorUnits} from '../money.ts';
import {handing, split} from '../home.ts';
import {
  cameInUnder,
  milestone,
  onTrack,
  paidOffOn,
  type Sticker,
} from '../stickers.ts';
import {prevDay} from '../repeat.ts';
import {
  fixedMonth,
  flowMonth,
  got,
  headInMain,
  monthDays,
  readHeadDef,
  namedStart,
  plannedStart,
  scheduleProblem,
  settingAt,
  type Day,
  readDaySet,
  readEarly,
  type Schedule,
  headMonths,
  incomeMonths,
  inMain,
  localDay,
  monthName,
  monthStart,
  nextStart,
  dayOf,
  addMonths,
  targetMonth,
  type Flow,
  type IncomeHead,
  type Month,
} from '../months.ts';
import {
  BUDGET_FIGURES,
  COLS,
  FIGURES,
  ROWS,
  colOf,
  monthsIn,
  pick,
  pivotTables,
  resolveRange,
  type Cell,
  type Fact,
  type MainCell,
} from '../analytics.ts';
import {
  asDecimals,
  createSql,
  csv,
  decimal,
  fileName,
  specOf,
  tableOf,
  zip,
  type Cell as ExportCell,
  type Table,
} from '../exports.ts';
import {samples, type ConsoleTable} from '../sqldocs.ts';
import {
  headWithModels,
  modelAt,
  modelsOf,
  PLAN_KEYS,
  planAt,
  workspaceWithModels,
  type Model,
} from '../models.ts';
import * as readers from '../check.ts';
import {
  entryCommon,
  Refused,
  byDateDesc,
  chainOrder,
  draftTotals,
  entryInMain,
  exportedSince,
  fieldsJson,
  firstMember,
  headChanged,
  headOut,
  idsOut,
  merged,
  placeAmounts,
  placeIn,
  placeOut,
  planOnly,
  plansOut,
  readViewVar,
  sharesIn,
  sharesOut,
  stickerHead,
  stopOf,
  tagsOf,
  type AccountEntry,
  type AttentionItem,
  type Budget,
  type Bytes,
  type DraftView,
  type DraftsView,
  type EntryOut,
  type ExportStatus,
  type HeadExtra,
  type HeadMonthView,
  type HeadStop,
  type Holding,
  type HomeIncome,
  type HomeView,
  type LogRow,
  type LogView,
  type PivotView,
  type Place,
  type Plain,
  type ProjectionView,
  type RuleSummary,
  type SavedView,
  type ScenariosView,
  type Snippet,
  type TagCount,
  type TagEntries,
  type ViewVar,
} from './shared.ts';
import {EngineMoney} from './money.ts';
import type {Engine} from '../engine.ts';

/**
 * The month's day, models and drafts, analytics, tags and views, the console, exports and the projection.
 */
export abstract class EnginePlans extends EngineMoney {
  // --- the month's day (step 5, part 4, version 23) --------------------------

  /**
   * Set a new month's day from a month that did not start yet (16a, 1a in
   * PR 4).
   *
   * The new day is a day of the month, or the last working day. The month
   * before becomes short or long, so that the next month starts on the new
   * day. This change replaces a change that is already planned from that
   * month or later. The engine refuses the change if a live budget model
   * then does not start on its day, because its month will move.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param from - The month that the new day starts from.
   * @param set - The day of the month, or the rule `last_working`.
   * @param today - The date of today.
   * @throws ApiError if the device is offline.
   * @throws Error if the month's day is not set, or if the month already
   *   started. Also if the month before has no days, or if a live budget
   *   model will move.
   * @throws Malformed if a field has an incorrect type.
   */
  async setDay(
    hex: string,
    from: string,
    set: {day?: number; rule?: 'last_working'},
    today = localDay()
  ): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    const w = ws.record() ?? {};
    if (w.month_day === undefined) throw new Error("Set the month's day first");
    const now = monthDays(w);
    if (namedStart(from, now) <= today)
      throw new Error('That month started. Pick a later one.');
    const days = [
      ...readers.listOf(w.days ?? [], readDaySet).filter(x => x.from < from),
      {from, ...(set.rule ? {rule: set.rule} : {day: set.day!})},
    ];
    const sched = monthDays({...w, days});
    const next: Schedule =
      // The days are given, thus `sched` is a schedule.
      typeof sched === 'number' ? {base: sched, days: [], early: []} : sched;
    if (namedStart(from, next) <= today)
      throw new Error(
        'With that day, the month would start before today. Pick a later one.'
      );
    if (scheduleProblem(next))
      throw new Error(
        'The month before would have no days. Pick a later month.'
      );
    for (const m of this.modelsIn(ws)) {
      const ym = monthName(m.from, now);
      const word = monthYear(ym);
      if (monthStart(m.from, next) !== m.from)
        throw new Error(
          `${m.reason} is live from ${word}: its month would move. Change the day from a month after it.`
        );
    }
    await this.write(hex, 'workspace', ws.id, 'update', {days});
  }

  /**
   * Start next month early (16a).
   *
   * The start can be a maximum of 7 days before the planned start, and it is
   * for that month only. The money of the month is given at the early start.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param today - The date of today.
   * @throws ApiError if the device is offline.
   * @throws Error if next month starts in more than 7 days.
   * @throws Malformed if a field has an incorrect type.
   */
  async startEarly(hex: string, today = localDay()): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    const w = ws.record() ?? {};
    const day = monthDays(w);
    const next = monthName(nextStart(monthStart(today, day), day), day);
    const planned = plannedStart(next, day);
    if (Math.round((Date.parse(planned) - Date.parse(today)) / 864e5) > 7)
      throw new Error('Up to 7 days early only');
    const early = [
      ...readers.listOf(w.early ?? [], readEarly),
      {month: next, on: today},
    ];
    await this.write(hex, 'workspace', ws.id, 'update', {early});
  }

  /**
   * Undo an early start (4b, PR 4).
   *
   * The undo is possible only on the day of the early start, and only if no
   * money was spent since.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param today - The date of today.
   * @throws ApiError if the device is offline.
   * @throws Error if the early start was not today, or if money was spent.
   * @throws Malformed if a field has an incorrect type.
   */
  async undoEarly(hex: string, today = localDay()): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    const w = ws.record() ?? {};
    const list = readers.listOf(w.early ?? [], readEarly);
    const e = list.find(x => x.on === today);
    if (!e) throw new Error('Only on the day that it started');
    if (
      ws
        .liveEntries()
        .some(x => x.type === 'spend' && readers.str(x.fields.date) >= today)
    )
      throw new Error('Someone spent money from it');
    await this.write(hex, 'workspace', ws.id, 'update', {
      early: list.filter(x => x !== e),
    });
  }

  /**
   * Show the month's day as the menu of the Budget shows it.
   *
   * The result has these parts:
   * - The setting now, and each change that is planned.
   * - If next month can start early, and its planned start.
   * - An early start that the user can undo today.
   *
   * @param ws - The workspace.
   * @param today - The date of today.
   * @returns `now`, `planned`, `early` and `undo`.
   */
  private dayView(ws: Workspace, today: string) {
    const w = ws.record() ?? {};
    const day = monthDays(w);
    const start = monthStart(today, day);
    const name = monthName(start, day);
    const s = typeof day === 'number' ? null : day;
    /**
     * Get the month's day that applies to a month.
     *
     * @param ym - The month.
     * @returns The day, or the rule `last_working`.
     */
    const setting = (ym: string) =>
      s
        ? settingAt(ym, s) === 'last_working'
          ? {rule: 'last_working'}
          : {day: settingAt(ym, s)}
        : {day};
    const next = monthName(nextStart(start, day), day);
    const planned = plannedStart(next, day);
    const away = Math.round((Date.parse(planned) - Date.parse(today)) / 864e5);
    const undo = s?.early.find(x => x.on === today && x.month === name);
    return {
      now: setting(name),
      planned: (s?.days ?? [])
        .filter(x => x.from > name)
        .map(x => ({...x, name: x.from})),
      early: away >= 1 && away <= 7 && !undo ? {name: next, planned} : null,
      undo: undo
        ? {
            name: undo.month,
            spent: ws
              .liveEntries()
              .some(
                x => x.type === 'spend' && readers.str(x.fields.date) >= today
              ),
          }
        : null,
    };
  }

  /**
   * Tell if the stickers are on for the user (PR 8, version 13).
   *
   * The switch is on the record of the personal workspace of the user. Thus
   * it gets to all the devices of the user (1a).
   *
   * @returns True if the stickers are on, or if there is no personal
   *   workspace.
   */
  async stickersOn(): Promise<boolean> {
    const ps = this.personalHex();
    return !ps || (await this.open(ps)).record()?.stickers !== false;
  }

  /**
   * Set the stickers on or off for the user.
   *
   * @param on - True to show the stickers.
   * @throws Error if the user has no personal workspace.
   */
  async setStickers(on: boolean): Promise<void> {
    const ps = this.personalHex();
    if (!ps) throw new Error('no personal workspace');
    const ws = await this.open(ps);
    await this.write(
      ps,
      'workspace',
      ws.id,
      ws.existing('workspace', ws.id).exists ? 'update' : 'create',
      {stickers: on}
    ); // There is no record until the workspace has a main currency.
  }

  /**
   * Get the stickers for each screen, from the records (2a).
   *
   * There are no stickers when the switch is off. Each sticker shows until
   * the end of its month.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param today - The date of today.
   * @returns `on`, the stickers of the budget heads and the loans, and the
   *   other stickers.
   * @throws Malformed if a field has an incorrect type.
   */
  async stickers(
    hex: string,
    today = localDay()
  ): Promise<{
    on: boolean;
    heads: Record<string, Sticker>;
    loans: Record<string, string>;
    fresh?: boolean;
    firstEntry?: string | null;
    onTrack?: boolean;
    backedUp?: boolean;
  }> {
    if (!(await this.stickersOn())) return {on: false, heads: {}, loans: {}};
    const ws = await this.open(hex);
    const b = await this.budget(hex, today);
    const start = readers.optStr(b.month?.start) ?? monthStart(today, 1);
    const heads: Record<string, Sticker> = {};
    for (const h of b.heads) {
      const sh = stickerHead(h);
      const s = cameInUnder(sh, today) ?? milestone(sh, today);
      if (s) heads[h.id] = s;
    }
    // Find the first spend of the workspace: the earliest that is still
    // recorded. A spend that is not sent is the newest (8a, 8b).
    const live = ws.liveEntries();
    const made = ws.creators('spend');
    const spends = live
      .filter(e => e.type === 'spend')
      .map(e => ({e, c: made.get(wire.hex(e.id))}))
      .toSorted((x, y) => (x.c?.seq ?? Infinity) - (y.c?.seq ?? Infinity));
    const first = spends[0];
    const firstOn = first
      ? first.c
        ? localDay(new Date(first.c.at))
        : today
      : null;
    const loans: Record<string, string> = {};
    const loanIds = new Set(
      ws
        .entities('account')
        .filter(a => LOAN_TYPES.includes(readers.str(a.fields.type)))
        .map(a => wire.hex(a.id))
    );
    // Do one pass through the entries, not one for each loan (review C.3.4).
    const byLoan = new Map<string, Array<{date: string; n: number}>>();
    for (const e of live) {
      for (const [x, n] of effects(e.type, e.fields)) {
        const k = wire.hex(x);
        if (loanIds.has(k))
          byLoan.set(k, [
            ...(byLoan.get(k) ?? []),
            {date: readers.str(e.fields.date), n},
          ]);
      }
    }
    for (const {id, fields: a} of ws.entities('account')) {
      if (!loanIds.has(wire.hex(id))) continue;
      const sign = owes(readers.str(a.type), a.owed === true) ? -1 : 1;
      const changes = (byLoan.get(wire.hex(id)) ?? []).map(c => ({
        date: c.date,
        n: sign * c.n,
      }));
      const on = paidOffOn(sign * readers.num(a.opening), changes);
      if (on && on >= start && on <= today) loans[wire.hex(id)] = on;
    }
    return {
      on: true,
      heads,
      loans,
      fresh: b.month?.n === 1,
      firstEntry: first && firstOn! >= start ? wire.hex(first.e.id) : null,
      onTrack: onTrack(
        b.heads.map(stickerHead),
        today,
        b.month ?? dayOf(today, 1)
      ),
      // An export of all the workspace this month, after its reminder on the
      // first day of the month (`design.md`, 10b).
      backedUp: exportedSince(ws, start, today),
    };
  }

  /**
   * Set the expected income, one time (build.md, Income).
   *
   * The expected income is an amount in the main currency for each month,
   * from the first day of a month.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param from - The first day of the month that it starts from.
   * @param amount - The amount for each month.
   * @throws ApiError if the device is offline.
   */
  async setExpected(hex: string, from: string, amount: number): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    await this.write(hex, 'workspace', ws.id, 'update', {
      expected: [{from, amount}],
    });
  }

  /**
   * Record which account holds the leftover of each month that ended.
   *
   * This works offline, as the answer for a target does. If there are two
   * answers for one month, the first answer that the server gets counts.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param answers - The answers, as [{month, account}].
   * @param today - The date of today.
   * @throws Error if a month does not wait for an answer now.
   */
  async answerLeftovers(
    hex: string,
    answers: Array<{month: string; account: string}>,
    today = localDay()
  ): Promise<void> {
    const waiting = new Set(
      ((await this.budget(hex, today)).income?.waiting ?? []).map(m => m.start)
    );
    if (answers.some(a => !waiting.has(a.month)))
      throw new Error('another person answered that first');
    for (const a of answers)
      await this.write(hex, 'leftover', f.newId(), 'create', {
        month: a.month,
        account: wire.fromHex(a.account),
      });
  }

  /**
   * Set the ratio of Home from a day. The screen gives today.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param from - The day that the ratio starts from.
   * @param shares - The shares as [{member, part}], for all the members. The
   *   parts add up to 10,000.
   * @throws ApiError if the device is offline.
   */
  async setRatio(
    hex: string,
    from: string,
    shares: wire.Fields[]
  ): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    const ratio = wire.fieldsList(ws.record()?.ratio ?? []);
    await this.write(hex, 'workspace', ws.id, 'update', {
      ratio: [...ratio, {from, shares: sharesIn(shares)}],
    });
  }

  /**
   * Set new shares after a member joins or leaves (answers 6c, 11).
   *
   * First, the engine sets the ratio of Home from next month, if the user
   * asks for it. Then it sets each budget head that has its own shares. These
   * changes go into the draft for next month (18b). If there is no draft, the
   * engine starts one for them.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param shares - The new ratio of Home, as in `setRatio`, or null.
   * @param heads - The budget heads, as [{id, shares}]. The shares are as in
   *   `setRatio`.
   * @param reason - The reason for a new draft.
   * @param today - The date of today.
   * @returns The ID of the draft, as hex.
   */
  async setShares(
    hex: string,
    shares: wire.Fields[] | null,
    heads: Array<{id: string; shares: wire.Fields[]}>,
    reason = 'Members changed',
    today = localDay()
  ): Promise<string> {
    const ws = await this.open(hex);
    const draft = await this.draftFor(hex, ws, today, clip(reason, NAME_MAX));
    if (shares) await this.editDraft(hex, draft, {ratio: shares}, today);
    for (const h of heads)
      await this.planHead(hex, draft, h.id, {shares: h.shares});
    return draft;
  }

  // --- budget models and drafts (step 5, part 1, version 20) -----------------

  /**
   * Get the budget models of a workspace.
   *
   * Each model starts from the first day of its month as that day is now. A
   * month that started early takes its model with it (16a, PR 4).
   *
   * @param ws - The workspace.
   * @returns The budget models.
   */
  protected modelsIn(ws: Workspace): Model[] {
    const day = monthDays(ws.record());
    const list = modelsOf(
      ws.entities('model').map(e => ({id: wire.hex(e.id), fields: e.fields}))
    );
    return typeof day === 'number'
      ? list
      : list.map(m => ({...m, from: monthStart(m.from, day)}));
  }

  /**
   * Get the record of the workspace as the budget models make it (models.ts).
   *
   * @param ws - The workspace.
   * @param models - The budget models.
   * @returns The fields of the record.
   */
  protected wsFields(ws: Workspace, models = this.modelsIn(ws)): wire.Fields {
    return workspaceWithModels(ws.record() ?? {}, models);
  }

  /**
   * Get the budget heads as the budget models make them (models.ts).
   *
   * @param ws - The workspace.
   * @param models - The budget models.
   * @returns The budget heads, with their fields from the models.
   */
  protected modelHeads(
    ws: Workspace,
    models = this.modelsIn(ws)
  ): Array<{id: Bytes; fields: wire.Fields; conflict: boolean}> {
    return ws.entities('head').map(e => ({
      ...e,
      fields: headWithModels(e.fields, wire.hex(e.id), models),
    }));
  }

  /**
   * Get the budget heads that a draft plans.
   *
   * @param ws - The workspace.
   * @param draft - The ID of the draft, as hex.
   * @returns The plan of each budget head, by the ID of the budget head.
   * @throws Malformed if a field has an incorrect type.
   */
  private draftHeads(ws: Workspace, draft: string): Map<string, wire.Fields> {
    const out = new Map<string, wire.Fields>();
    for (const e of ws.entities('draft_head'))
      if (wire.hex(readers.bytes(e.fields.draft)) === draft)
        out.set(wire.hex(readers.bytes(e.fields.head)), e.fields);
    return out;
  }

  /**
   * Find the budget model that the month of a draft uses now, if the draft
   * is behind (13a).
   *
   * The draft is behind if that model is not the model that the draft was
   * planned from.
   *
   * @param models - The budget models.
   * @param d - The fields of the draft.
   * @returns The model, or null if the draft is live or not behind.
   * @throws Malformed if a field has an incorrect type.
   */
  private behind(models: Model[], d: wire.Fields): Model | null {
    if (d.live) return null;
    const m = modelAt(models, readers.str(d.month));
    return m && m.id !== (d.base ? wire.hex(readers.bytes(d.base)) : null)
      ? m
      : null;
  }

  /**
   * Find the target answer for each budget head that a draft holds.
   *
   * This is 1a in the checklist.
   *
   * @param ws - The workspace.
   * @returns For each budget head: the draft, its month and its reason.
   * @throws Malformed if a field has an incorrect type.
   */
  protected draftAnswers(
    ws: Workspace
  ): Map<string, {draft: string; month: string; reason: string}> {
    const out = new Map<
      string,
      {draft: string; month: string; reason: string}
    >();
    for (const e of ws.entities('draft_head')) {
      const answer = e.fields.answer;
      if (!(wire.isFields(answer) && answer.choice)) continue;
      const d = ws.entity('draft', readers.bytes(e.fields.draft));
      if (!d || d.deleted) continue;
      out.set(wire.hex(readers.bytes(e.fields.head)), {
        draft: wire.hex(readers.bytes(e.fields.draft)),
        month: readers.str(d.fields.month),
        reason: readers.str(d.fields.reason),
      });
    }
    return out;
  }

  /**
   * List the drafts of a workspace (3a).
   *
   * The drafts that are not live come first, in the sequence of their months.
   * Then come the drafts that are live, the newest first.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param today - The date of today.
   * @returns The drafts, next month, the name of next month, and the names
   *   of the members.
   */
  async drafts(hex: string, today = localDay()): Promise<DraftsView> {
    const ws = await this.open(hex);
    const models = this.modelsIn(ws);
    const day = monthDays(ws.record());
    const rows = ws.entities('draft').map(({id, fields: d}) => {
      const made = ws.creator('draft', id);
      const live = d.live
        ? models.find(m => m.id === wire.hex(readers.bytes(d.live)))
        : undefined;
      const liveMade = live ? ws.creator('model', wire.fromHex(live.id)) : null;
      return {
        id: wire.hex(id),
        month: readers.str(d.month, 'month'),
        name: monthName(readers.str(d.month), day),
        reason: readers.str(d.reason, 'reason'),
        by: made ? wire.hex(made.author) : this.userHex,
        at: made?.at ?? null,
        changes: live
          ? live.changed.length
          : this.draftChanges(ws, wire.hex(id), d, models).length,
        live: live
          ? {
              by: liveMade ? wire.hex(liveMade.author) : this.userHex,
              at: liveMade?.at ?? null,
            }
          : null,
        behind: !!this.behind(models, d),
      };
    });
    rows.sort(
      (a, b) =>
        +!!a.live - +!!b.live ||
        (a.live
          ? (b.live!.at ?? Infinity) - (a.live.at ?? Infinity)
          : a.month.localeCompare(b.month) ||
            (a.at ?? Infinity) - (b.at ?? Infinity))
    );
    const next = nextStart(monthStart(today, day), day);
    const names = await this.nameMap(
      hex,
      ws,
      new Set(
        rows.flatMap(r => [r.by, r.live?.by].filter((x): x is string => !!x))
      )
    );
    return {drafts: rows, next, nextName: monthName(next, day), names};
  }

  /**
   * Find what a draft changes from the live budget for its month.
   *
   * The page of the draft counts with the same rules (review A.2).
   *
   * @param ws - The workspace.
   * @param id - The ID of the draft, as hex.
   * @param d - The fields of the draft.
   * @param models - The budget models.
   * @returns The IDs of the changed budget heads, then `expected` and
   *   `ratio` if they changed.
   * @throws Malformed if a field has an incorrect type.
   */
  private draftChanges(
    ws: Workspace,
    id: string,
    d: wire.Fields,
    models: Model[]
  ): string[] {
    const month = readers.str(d.month);
    const day = monthDays(ws.record());
    const out: string[] = [];
    for (const [h, p] of this.draftHeads(ws, id)) {
      const head = ws.entity('head', wire.fromHex(h));
      if (
        !head ||
        head.deleted ||
        monthStart(readers.str(head.fields.from), day) > month
      )
        continue;
      const live = planAt(head.fields, h, models, month);
      if (headChanged(live, {...live, ...planOnly(p)}, p, null)) out.push(h);
    }
    const w = this.wsFields(ws, models);
    const now = draftTotals(w, month, day, null);
    const drafted = {
      expected: d.expected || now.expected,
      ratio: Array.isArray(d.ratio) && d.ratio.length ? d.ratio : now.ratio,
    };
    if (!!drafted.expected && drafted.expected !== now.expected)
      out.push('expected');
    if (!wire.same(drafted.ratio, now.ratio)) out.push('ratio');
    return out;
  }

  /**
   * Show a draft as its screen shows it (round 2).
   *
   * The result has these parts:
   * - All the budget heads, by group.
   * - The live plan for its month, next to the plan of the draft.
   * - The check: what the budget heads get each month, against the expected
   *   income.
   *
   * A draft that is live compares with the budget as it was before the
   * draft.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the draft, as hex.
   * @param against - The ID of another draft to compare with (12a), or null.
   * @param today - The date of today.
   * @returns The draft, its groups and budget heads, and the check.
   * @throws Error if the draft is not there.
   * @throws Malformed if a field has an incorrect type.
   */
  async draft(
    hex: string,
    id: string,
    against: string | null = null,
    today = localDay()
  ): Promise<DraftView> {
    const ws = await this.open(hex);
    const all = this.modelsIn(ws);
    const d = ws.entity('draft', wire.fromHex(id));
    if (!d || d.deleted) throw new Error('That draft is not here any more');
    const liveModel = d.fields.live
      ? all.find(m => m.id === wire.hex(readers.bytes(d.fields.live)))
      : undefined;
    const models = liveModel ? all.slice(0, all.indexOf(liveModel)) : all;
    const w = this.wsFields(ws, models);
    const day = monthDays(w);
    const month = readers.str(d.fields.month);
    const main = readers.optStr(w.currency) ?? null;
    const b = await this.budget(hex, today);
    const mine = this.draftHeads(ws, id);
    const other = against ? ws.entity('draft', wire.fromHex(against)) : null;
    const theirs = other ? this.draftHeads(ws, against!) : null;
    const saved = new Map(
      b.heads.map(h => [
        h.id,
        h.month
          ? (h.refill ? h.month.left : h.month.put) -
            (h.refill ? 0 : h.month.given)
          : 0,
      ])
    );
    /**
     * Calculate what a budget head gets each month with a plan.
     *
     * @param h - The fields of the budget head.
     * @param p - The plan.
     * @param hid - The ID of the budget head, as hex.
     * @returns The amount for each month, in the currency of the budget head.
     * @throws Malformed if a field has an incorrect type.
     */
    const perMonth = (h: wire.Fields, p: wire.Fields, hid: string): number => {
      if (h.kind === 'target')
        return p.target
          ? targetMonth(
              readers.num(p.target),
              (readers.optStr(p.by) || '').slice(0, 7),
              saved.get(hid) ?? 0,
              month,
              day
            )
          : 0;
      return (
        fixedMonth(
          readers.str(h.kind),
          readers.optNum(p.amount) ?? 0,
          (readers.optNum(p.every) || readers.optNum(h.every)) ?? 1
        ) ?? 0
      );
    };
    /**
     * Change an amount of a budget head into the main currency.
     *
     * @param h - The fields of the budget head.
     * @param p - The plan.
     * @param n - The amount.
     * @returns The amount in the main currency.
     */
    const asMain = (h: wire.Fields, p: wire.Fields, n: number) =>
      h.currency === main ? n : headInMain({...h, ...p}, n);
    const total = {live: 0, draft: 0};
    let changes = 0;
    const groups = ws
      .entities('group')
      .map(({id: gid, fields: g}) => {
        const heads = ws
          .entities('head')
          .filter(
            e =>
              wire.equal(readers.bytes(e.fields.group), gid) &&
              e.fields.kind !== HOME_KIND
          )
          .map(({id: eid, fields: h}) => {
            const hid = wire.hex(eid);
            const bh = b.heads.find(x => x.id === hid);
            const st = bh?.stop;
            const liveStop = liveModel?.heads[hid]?.stop;
            if (
              st &&
              !st.open &&
              (st.from < month ||
                (st.from === month &&
                  !(wire.isFields(liveStop) && liveStop.how)))
            )
              return null; // The budget head stopped already.
            // The budget head is added for a later month.
            if (monthStart(readers.str(h.from), day) > month) return null;
            const live = planAt(h, hid, models, month);
            const was = theirs
              ? {...live, ...planOnly(theirs.get(hid) ?? {})}
              : live;
            const headDraft = liveModel
              ? {...live, ...planOnly(liveModel.heads[hid] ?? {})}
              : {...live, ...planOnly(mine.get(hid) ?? {})};
            const own = liveModel
              ? (liveModel.heads[hid] ?? {})
              : (mine.get(hid) ?? {});
            const answer =
              wire.isFields(own.answer) && own.answer.choice
                ? own.answer
                : null;
            const stop = stopOf(own); // This is version 21.
            const wasStop = stopOf(theirs?.get(hid) ?? {});
            const changed = headChanged(was, headDraft, own, wasStop);
            if (changed) changes++;
            /**
             * Calculate what a budget head gets each month.
             *
             * @param p - The plan.
             * @param s - The stop, or null.
             * @returns The amount, or 0 if the budget head stops or pauses.
             */
            const pay = (p: wire.Fields, s: wire.Fields | null) =>
              s || p.paused ? 0 : perMonth(h, p, hid);
            const [a, n] = [pay(was, wasStop), pay(headDraft, stop)];
            total.live += asMain(h, was, a);
            total.draft += asMain(h, headDraft, n);
            return {
              id: hid,
              name: readers.str(h.name, 'name'),
              kind: readers.str(h.kind, 'kind'),
              currency: readers.str(h.currency, 'currency'),
              minor: readers.num(h.minor, 'minor'),
              refill: h.refill === true,
              own: Array.isArray(h.shares) && h.shares.length > 0,
              live: plansOut(was),
              draft: plansOut(headDraft),
              perMonth: {live: a, draft: n},
              changed,
              note: readers.optStr(own.note) || null,
              answer,
              stop: stop
                ? {
                    how: stop.how,
                    into: wire.fieldsList(stop.into ?? []).map(x => ({
                      head: wire.hex(readers.bytes(x.head)),
                      part: readers.num(x.part, 'part'),
                      name:
                        readers.optStr(
                          ws.entity('head', readers.bytes(x.head))?.fields.name
                        ) ?? null,
                    })),
                  }
                : null,
              added:
                monthStart(readers.str(h.from), day) === month &&
                readers.str(h.from) > today,
              balance: bh?.balance ?? 0,
              pausedFrom: this.pausedFrom(models, hid, month, day),
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
        return {
          id: wire.hex(gid),
          name: readers.str(g.name, 'name'),
          colour: readers.optStr(g.colour, 'colour'),
          heads,
        };
      })
      .filter(g => g.heads.length);
    // Add your share of each household, as given this month. It is the same
    // in the two totals, because the draft does not plan the budget heads of
    // Home.
    for (const h of b.heads)
      if (h.kind === HOME_KIND && h.currency === main)
        [total.live, total.draft] = [
          total.live + (h.month?.given ?? 0),
          total.draft + (h.month?.given ?? 0),
        ];
    const was = draftTotals(w, month, day, other?.fields ?? null);
    const drafted = liveModel
      ? {
          expected: liveModel.expected || was.expected,
          ratio: liveModel.ratio?.length ? liveModel.ratio : was.ratio,
        }
      : {
          expected: d.fields.expected || was.expected,
          ratio:
            Array.isArray(d.fields.ratio) && d.fields.ratio.length
              ? d.fields.ratio
              : was.ratio,
        };
    const expectedChanged =
      !!drafted.expected && drafted.expected !== was.expected;
    const ratioChanged = !wire.same(drafted.ratio, was.ratio);
    changes += +expectedChanged + +ratioChanged;
    const behind = this.behind(all, d.fields);
    const made = ws.creator('draft', wire.fromHex(id));
    const liveMade = liveModel
      ? ws.creator('model', wire.fromHex(liveModel.id))
      : null;
    const later = all
      .filter(m => m.from > month && m !== liveModel)
      .map(m => ({
        from: m.from,
        name: monthName(m.from, day),
        reason: m.reason,
      }));
    const household = ws.state.kind === 'household';
    const names = await this.nameMap(
      hex,
      ws,
      new Set([
        made ? wire.hex(made.author) : this.userHex,
        ...(liveMade ? [wire.hex(liveMade.author)] : []),
        ...[...ws.state.members].filter(([, m]) => m.active).map(([u]) => u),
      ])
    );
    return {
      id,
      month,
      name: monthName(month, day),
      prev: monthName(monthStart(prevDay(month), day), day),
      reason: readers.str(d.fields.reason, 'reason'),
      by: made ? wire.hex(made.author) : this.userHex,
      live: liveModel
        ? {
            by: liveMade ? wire.hex(liveMade.author) : this.userHex,
            at: liveMade?.at ?? null,
          }
        : null,
      started: monthStart(today, day) >= month,
      // Its day does not start a month now, because the day changed (6b,
      // PR 4). The draft moves before it is made live.
      moved:
        !liveModel && monthStart(month, day) !== month
          ? {
              name: monthName(month, day),
              to: namedStart(monthName(month, day), day),
            }
          : null,
      behind: behind
        ? {
            id: behind.id,
            reason: behind.reason,
            name: monthName(behind.from, day),
          }
        : null,
      later,
      against: other
        ? {
            id: against,
            reason: readers.str(other.fields.reason, 'reason'),
            name: monthName(readers.str(other.fields.month), day),
          }
        : null,
      currency: main,
      minor: main ? minorUnits(main) : 2,
      groups,
      changes,
      household,
      names,
      members: [...ws.state.members]
        .filter(([, m]) => m.active)
        .map(([u]) => u),
      check: {
        heads: total,
        expected: household
          ? null
          : {
              live: was.expected ?? null,
              draft: drafted.expected ?? null,
              changed: expectedChanged,
            },
        ratio: household
          ? {
              live: was.ratio ? sharesOut(wire.fieldsList(was.ratio)) : null,
              draft: drafted.ratio
                ? sharesOut(wire.fieldsList(drafted.ratio))
                : null,
              changed: ratioChanged,
            }
          : null,
      },
    };
  }

  /**
   * Start a new draft for a month that did not start yet (13a).
   *
   * The draft is a copy of the live budget for that month. It holds only
   * what it changes.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param month - The month of the draft.
   * @param reason - The reason for the draft.
   * @param today - The date of today.
   * @returns The ID of the new draft, as hex.
   * @throws Error if the month already started.
   */
  async startDraft(
    hex: string,
    month: string,
    reason: string,
    today = localDay()
  ): Promise<string> {
    const ws = await this.open(hex);
    const models = this.modelsIn(ws);
    const day = monthDays(ws.record());
    if (month <= monthStart(today, day))
      throw new Error('That month started. Plan a later month.');
    const id = f.newId();
    const base = modelAt(models, month);
    await this.write(hex, 'draft', id, 'create', {
      month,
      reason,
      ...(base ? {base: wire.fromHex(base.id)} : {}),
    });
    return wire.hex(id);
  }

  /**
   * Change the reason, the month, the expected income or the ratio of Home of
   * a draft.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the draft, as hex.
   * @param x - The changes. An expected income of 0 keeps the live value. A
   *   ratio of [] keeps the live ratio. The ratio is [{member, part}].
   * @param today - The date of today.
   * @throws Error if the draft is not there or is live, or if the month
   *   already started.
   */
  async editDraft(
    hex: string,
    id: string,
    x: {
      reason?: string;
      month?: string;
      expected?: number;
      ratio?: wire.Fields[];
    },
    today = localDay()
  ): Promise<void> {
    const ws = await this.open(hex);
    const d = ws.entity('draft', wire.fromHex(id))?.fields;
    if (!d || d.live) throw new Error('You cannot change that draft now');
    const day = monthDays(ws.record());
    const sent: wire.Fields = {};
    if (x.reason !== undefined) sent.reason = x.reason;
    if (x.month !== undefined) {
      if (x.month <= monthStart(today, day))
        throw new Error('That month started. Pick a later month.');
      sent.month = x.month;
    }
    if (x.expected !== undefined) sent.expected = x.expected;
    if (x.ratio !== undefined) sent.ratio = sharesIn(x.ratio);
    if (Object.keys(sent).length)
      await this.write(hex, 'draft', wire.fromHex(id), 'update', sent);
  }

  /**
   * Set what a draft plans for a budget head.
   *
   * Each value replaces the value that is there. To go back to the live plan,
   * give the live values, with no note and no answer.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param draft - The ID of the draft, as hex.
   * @param head - The ID of the budget head, as hex.
   * @param headPlan - The plan: {amount?, every?, target?, by?, shares?,
   *   amount_main?, note?, answer?}.
   * @throws Error if the draft is not there or is live.
   */
  async planHead(
    hex: string,
    draft: string,
    head: string,
    headPlan: wire.Fields
  ): Promise<void> {
    const ws = await this.open(hex);
    const d = ws.entity('draft', wire.fromHex(draft))?.fields;
    if (!d || d.live) throw new Error('You cannot change that draft now');
    const id = f.draftHeadId(wire.fromHex(draft), wire.fromHex(head));
    const stop =
      headPlan.stop === undefined ? undefined : wire.fields(headPlan.stop);
    const sent: wire.Fields = {
      ...headPlan,
      ...(headPlan.shares
        ? {shares: sharesIn(wire.fieldsList(headPlan.shares))}
        : {}),
      ...(stop?.into
        ? {
            stop: {
              how: stop.how,
              into: wire.fieldsList(stop.into).map(x => ({
                head: wire.fromHex(readers.str(x.head)),
                part: x.part,
              })),
            },
          }
        : {}),
    };
    const was = ws.existing('draft_head', id);
    if (was.exists && !was.deleted)
      await this.write(hex, 'draft_head', id, 'update', sent);
    else
      await this.write(hex, 'draft_head', id, 'create', {
        draft: wire.fromHex(draft),
        head: wire.fromHex(head),
        ...sent,
      });
  }

  /**
   * Split a budget head in a draft (6a, 2a in PR 2).
   *
   * The engine adds the new budget heads now, in the group and the currency
   * of the budget head. Each new budget head has its amount for each month,
   * from the month of the draft (17a). The stop of the budget head gives each
   * new budget head its part of the remaining money. The parts are of SHARES.
   * If there is one part, all the money goes to it.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param draft - The ID of the draft, as hex.
   * @param head - The ID of the budget head, as hex.
   * @param parts - The new budget heads: name, amount and part.
   * @returns The IDs of the new budget heads, as hex.
   * @throws Error if the draft or the budget head is not there, or if the
   *   draft is live. Also if the parts do not add up to `SHARES`.
   * @throws Malformed if a field has an incorrect type.
   */
  async splitHead(
    hex: string,
    draft: string,
    head: string,
    parts: Array<{name: string; amount: number; part: number}>
  ): Promise<string[]> {
    const ws = await this.open(hex);
    const d = ws.entity('draft', wire.fromHex(draft))?.fields;
    const h = ws.entity('head', wire.fromHex(head))?.fields;
    if (!d || d.live || !h) throw new Error('You cannot change that draft now');
    if (!parts.length || parts.reduce((t, x) => t + x.part, 0) !== SHARES)
      throw new Error('The total of the parts must be 100%');
    const base = (readers.optNum(h.amount) || readers.optNum(h.target)) ?? 0; // A target that was monthly keeps amount 0 (review A.7).
    const rate =
      h.amount_main !== undefined && base
        ? readers.num(h.amount_main) / base
        : null;
    const ids: string[] = [];
    for (const x of parts) {
      ids.push(
        await this.addHead(hex, {
          name: x.name,
          group: wire.hex(readers.bytes(h.group)),
          currency: h.currency,
          kind: 'monthly',
          amount: x.amount,
          from: d.month,
          ...(rate !== null ? {amount_main: Math.round(x.amount * rate)} : {}),
          ...(Array.isArray(h.shares) && h.shares.length
            ? {shares: sharesOut(wire.fieldsList(h.shares))}
            : {}),
        })
      );
    }
    await this.planHead(hex, draft, head, {
      stop: {
        how: 'split',
        into: ids
          .map((id, i) => ({head: id, part: parts[i].part}))
          .filter(x => x.part > 0),
      },
    }); // If all goes to one, the others get none.
    return ids;
  }

  /**
   * Find the month when the current pause of a budget head started.
   *
   * The budget models before `month` give the pause.
   *
   * @param models - The budget models.
   * @param hid - The ID of the budget head, as hex.
   * @param month - The month.
   * @param day - The month's day.
   * @returns The name of the month, or null if the budget head is not paused
   *   then.
   */
  private pausedFrom(
    models: Model[],
    hid: string,
    month: string,
    day: Day
  ): string | null {
    let from: string | null = null;
    for (const m of models) {
      if (m.from > month || !m.heads[hid]) continue;
      from = m.heads[hid].paused ? (from ?? m.from) : null;
    }
    return from ? monthName(from, day) : null;
  }

  /**
   * Set a budget head in a draft back to the live plan.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param draft - The ID of the draft, as hex.
   * @param head - The ID of the budget head, as hex.
   * @throws Error if the draft is live.
   * @throws Malformed if a field has an incorrect type.
   */
  async unplanHead(hex: string, draft: string, head: string): Promise<void> {
    const ws = await this.open(hex);
    const d = ws.entity('draft', wire.fromHex(draft))?.fields;
    const h = ws.entity('head', wire.fromHex(head))?.fields;
    const was = ws.entity(
      'draft_head',
      f.draftHeadId(wire.fromHex(draft), wire.fromHex(head))
    )?.fields;
    if (!d || !h || !was) return;
    const live = planAt(h, head, this.modelsIn(ws), readers.str(d.month));
    const back: wire.Fields = {
      note: '',
      ...(was.answer ? {answer: {}} : {}),
      ...(was.stop ? {stop: {}} : {}),
    };
    for (const k of PLAN_KEYS)
      if (was[k] !== undefined) back[k] = live[k] ?? PLAN_EMPTY[k];
    if (back.shares) back.shares = sharesOut(wire.fieldsList(back.shares));
    await this.planHead(hex, draft, head, back);
  }

  /**
   * Bring a draft up to date after another draft is made live for its month
   * (13a).
   *
   * The draft is then planned from that other draft. It keeps its own
   * changes.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the draft, as hex.
   */
  async bringUpToDate(hex: string, id: string): Promise<void> {
    const ws = await this.open(hex);
    const d = ws.entity('draft', wire.fromHex(id))?.fields;
    const m = d && this.behind(this.modelsIn(ws), d);
    if (m)
      await this.write(hex, 'draft', wire.fromHex(id), 'update', {
        base: wire.fromHex(m.id),
      });
  }

  /**
   * Delete a draft that is not live yet, and its budget heads (3a).
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the draft, as hex.
   * @throws Error if the draft is not there or is live.
   * @throws Malformed if a field has an incorrect type.
   */
  async deleteDraft(hex: string, id: string): Promise<void> {
    const ws = await this.open(hex);
    const d = ws.entity('draft', wire.fromHex(id))?.fields;
    if (!d || d.live) throw new Error('A draft made live stays');
    for (const e of ws.entities('draft_head'))
      if (wire.hex(readers.bytes(e.fields.draft)) === id)
        await this.write(hex, 'draft_head', e.id, 'delete', {}, false);
    await this.write(hex, 'draft', wire.fromHex(id), 'delete', {});
  }

  /**
   * Make a draft live (2b, 13a).
   *
   * An earner does this online, for a month that did not start yet. The
   * draft must be planned from the live budget of now. The engine saves all
   * the budget from the month of the draft as a budget model. The months
   * before keep their budget models.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the draft, as hex.
   * @param today - The date of today.
   * @throws ApiError if the device is offline.
   * @throws Error if the draft is already live, is behind, has a month that
   *   started or moved, or changes nothing. Also if a stop is not possible.
   * @throws Malformed if a field has an incorrect type.
   */
  async makeLive(hex: string, id: string, today = localDay()): Promise<void> {
    this.needOnline();
    const v = await this.draft(hex, id, null, today);
    if (v.live) throw new Error('It is live');
    if (v.behind)
      throw new Error(
        `${v.behind.reason} became live after this draft started. Make this draft current first.`
      );
    if (v.started)
      throw new Error('Its month started. Move this draft to a later month.');
    if (v.moved)
      throw new Error(
        "The month's day changed after this draft started. Move it first."
      );
    const ws = await this.open(hex);
    const fields = this.modelFields(v, this.draftHeads(ws, id), true);
    if (!readers.listOf(fields.changed, readers.str).length)
      throw new Error('This draft does not change anything yet');
    const base = modelAt(this.modelsIn(ws), v.month);
    const model = f.newId();
    await this.write(
      hex,
      'model',
      model,
      'create',
      {
        ...fields,
        draft: wire.fromHex(id),
        ...(base ? {base: wire.fromHex(base.id)} : {}),
      },
      false
    );
    await this.write(hex, 'draft', wire.fromHex(id), 'update', {live: model});
  }

  /**
   * Make the fields of a budget model from the view of a draft (`draft()`).
   *
   * @param v - The view of the draft.
   * @param mine - The plan of each budget head in the draft.
   * @param strict - True to refuse a draft that cannot be made live.
   * @returns `from`, `reason`, `heads` and `changed`. Also the expected
   *   income and the ratio of Home, if the draft changes them.
   * @throws Error if `strict` is true and a stop is not possible.
   * @throws Malformed if a field has an incorrect type.
   */
  private modelFields(
    v: Awaited<ReturnType<Engine['draft']>>,
    mine: Map<string, wire.Fields>,
    strict: boolean
  ): wire.Fields {
    const heads: wire.Fields = {};
    const changed: string[] = [];
    for (const g of v.groups) {
      for (const h of g.heads) {
        const p: wire.Fields = {};
        for (const k of PLAN_KEYS)
          if (h.draft[k] !== undefined)
            p[k] =
              k === 'shares'
                ? sharesIn(wire.fieldsList(h.draft.shares))
                : h.draft[k];
        if (h.changed) {
          changed.push(h.id);
          const note = readers.optStr(mine.get(h.id)?.note);
          if (note) p.note = note;
          if (h.answer) p.answer = h.answer;
          if (h.stop)
            p.stop = {
              how: h.stop.how,
              ...(h.stop.how === 'close'
                ? {}
                : {
                    into: h.stop.into.map(x => ({
                      head: wire.fromHex(x.head),
                      part: x.part,
                    })),
                  }),
            };
        }
        heads[h.id] = p;
        if (!strict) continue;
        // A close needs the budget head at zero now (8b, 5 in PR 2). A budget
        // head that another stop gives money to must continue.
        if (h.stop?.how === 'close' && h.balance !== 0)
          throw new Error(
            `${h.name} has ${formatAmount(Math.abs(h.balance), h.currency, h.minor)} ${h.balance < 0 ? 'over' : 'left'}. Move money first, then close it.`
          );
        for (const x of h.stop?.into ?? []) {
          const to = v.groups
            .flatMap(gg => gg.heads)
            .find(y => y.id === x.head);
          if (!to || to.stop)
            throw new Error(
              `${x.name ?? 'A head'} that ${h.name} goes into also stops. Pick another.`
            );
        }
      }
    }
    const c = v.check;
    if (c.expected?.changed) changed.push('expected');
    if (c.ratio?.changed) changed.push('ratio');
    return {
      from: v.month,
      reason: v.reason,
      heads,
      changed,
      ...(c.expected?.draft ? {expected: c.expected.draft} : {}),
      ...(c.ratio?.draft ? {ratio: sharesIn(c.ratio.draft)} : {}),
    };
  }

  // --- analytics (step 6, part 1) --------------------------------------------

  /**
   * Get the wide view, over and under, and trends, for a range of budget
   * months (round 2: 2b, 7a).
   *
   * Each budget head has its months as the Budget calculates them, by group.
   * The months are in its own currency and in the main currency (7a, 5a in
   * PR 1). A budget head shows only for the months when it was there (6a,
   * PR 1). The engine does not keep this data in the database.
   *
   * The engine keeps the result for each range until a change occurs, as it
   * does for `budget()`. The pivot and the exports ask for it again (review
   * C.4.3).
   *
   * @param hex - The ID of the workspace, as hex.
   * @param range - The range of months, or null for the default range.
   * @param today - The date of today.
   * @returns The analytics.
   */
  async analytics(
    hex: string,
    range: string | null = null,
    today = localDay()
  ): ReturnType<Engine['workAnalytics']> {
    await this.open(hex);
    const key = `${today}|${range}|${[...this.workspaces].map(([h, w]) => `${h}:${w.version}:${w.appliedSeq}`).join(',')}`;
    const kept = this.analyticsKept.get(hex);
    if (kept?.key === key) return kept.value;
    const value = this.workAnalytics(hex, range, today);
    this.analyticsKept.set(hex, {key, value});
    value.catch(() => this.analyticsKept.delete(hex));
    return value;
  }

  /**
   * Calculate the analytics for `analytics()`, which keeps the result.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param range - The range of months, or null for the default range.
   * @param today - The date of today.
   * @returns The months, the main currency, the groups, the budget heads
   *   with their cells, and the currencies.
   * @throws Malformed if a field has an incorrect type.
   */
  private async workAnalytics(
    hex: string,
    range: string | null,
    today: string
  ) {
    const ws = await this.open(hex);
    const b = await this.budget(hex, today);
    const models = this.modelsIn(ws);
    const w = this.wsFields(ws, models);
    const day = monthDays(w);
    const main = readers.optStr(w.currency) ?? null;
    const now = monthName(monthStart(today, day), day);
    const r = resolveRange(range, now);
    const months = monthsIn(r.from, r.to);
    const spentMain = this.spentInMain(ws, b, main, day);
    const heads = b.heads
      .map(h => {
        const byName = new Map(h.months.map(m => [m.name, m]));
        if (!months.some(n => byName.has(n))) return null;
        const fields = headWithModels(
          ws.entity('head', wire.fromHex(h.id))!.fields,
          h.id,
          models
        );
        const home = h.kind === HOME_KIND;
        const cells = months.map((n): Cell | null => {
          const m = byName.get(n);
          if (!m) return null;
          const monthPlan = wire
            .fieldsList(fields.plans ?? [])
            .findLast(x => readers.str(x.from) <= m.start);
          const planned =
            home || h.kind === 'target'
              ? null
              : (fixedMonth(
                  h.kind,
                  readers.optNum(monthPlan?.amount) ??
                    readers.num(fields.amount),
                  readers.optNum(monthPlan?.every) ||
                    readers.optNum(fields.every)
                ) ?? null);
          return {
            given: m.given,
            got: got(m),
            spent: m.spent - m.refunded + (m.handed ?? 0),
            left: m.left,
            carried: m.carried,
            paused: !!m.paused,
            waiting: m.state === 'waiting',
            planned,
          };
        });
        /**
         * Change an amount of the budget head into the main currency.
         *
         * @param n - The amount.
         * @returns The amount in the main currency, or null if there is no
         *   rate.
         */
        const rate = (n: number): number | null =>
          h.currency === main
            ? n
            : fields.amount_main
              ? headInMain(fields, n)
              : null;
        const mainCells = months.map((n, i): MainCell | null => {
          const m = byName.get(n);
          const c = cells[i];
          if (!m || !c) return null;
          if (h.currency === main)
            return {got: c.got, spent: c.spent, missing: 0};
          if (home) {
            // Its share tells what it is in the main currency (answer 19b).
            // The money that you handed over goes at that rate.
            const g = m.givenMain ?? null;
            const handed = m.handed
              ? g !== null && m.given
                ? Math.round((m.handed * g) / m.given)
                : null
              : 0;
            const x = spentMain.get(`${h.id}|${n}`) ?? {n: 0, missing: 0};
            return {
              got: g,
              spent: x.n + (handed ?? 0),
              missing: x.missing + (handed === null ? 1 : 0),
            };
          }
          const x = spentMain.get(`${h.id}|${n}`) ?? {n: 0, missing: 0};
          return {got: rate(c.got), spent: x.n, missing: x.missing};
        });
        return {
          id: h.id,
          name: h.name,
          group: h.group,
          kind: h.kind,
          currency: h.currency,
          minor: h.minor,
          colour: h.colour ?? null,
          closed:
            h.stop && !h.stop.open
              ? {name: h.stop.name, how: h.stop.how}
              : null,
          cells,
          main: mainCells,
          rate:
            h.currency === main
              ? 1
              : fields.amount_main
                ? headInMain(fields, 1_000_000) / 1_000_000
                : null, // This is for the remaining money, in a pivot.
        };
      })
      .filter(h => h !== null);
    const shown = new Set(heads.map(h => h.id));
    // Do not show the months before the first month that any budget head
    // had. The range starts at the first month that has data.
    const lead = Math.max(
      0,
      months.findIndex((month, i) => heads.some(h => h.cells[i]))
    );
    for (const h of heads)
      [h.cells, h.main] = [h.cells.slice(lead), h.main.slice(lead)];
    const kept = heads.length ? months.slice(lead) : months;
    return {
      now,
      range: r.key,
      from: kept[0],
      to: r.to,
      months: kept,
      main,
      mainMinor: main ? minorUnits(main) : 2,
      groups: b.groups
        .map(g => ({
          id: g.id,
          name: g.name,
          colour: g.colour ?? null,
          heads: g.heads.filter(h => shown.has(h.id)).map(h => h.id),
        }))
        .filter(g => g.heads.length),
      heads,
      currencies: [
        ...new Set(heads.map(h => readers.str(h.currency))),
      ].toSorted((a, c) =>
        a === main ? -1 : c === main ? 1 : a.localeCompare(c)
      ),
    };
  }

  /**
   * Make a function that tells which budget head an entry counts in, and in
   * which month.
   *
   * An entry on a budget head counts in that budget head. From the month of
   * a stop, it counts in the budget head that took over. The function goes
   * along a chain of stops (A into B, then B into C). The month is in the
   * months of the budget head of the entry (review A.5, A.11, C.2.12).
   *
   * @param ws - The workspace.
   * @param b - The budget.
   * @param day - The month's day.
   * @returns A function of the ID of a budget head and a date. It gives the
   *   ID of the budget head that the entry counts in, and the start of its
   *   month.
   */
  protected countsIn(
    ws: Workspace,
    b: Budget,
    day: Day
  ): (hid: string, date: string) => {head: string; at: string} {
    const fromOf = this.headFrom(ws);
    /**
     * Get the first month of a budget head.
     *
     * @param hid - The ID of the budget head, as hex.
     * @returns The start of the first month.
     * @throws Malformed if a field has an incorrect type.
     */
    const first = (hid: string) => monthStart(fromOf(hid), day);
    const takers = new Map(
      b.heads.flatMap(h =>
        h.stop && !h.stop.open && h.stop.into?.length
          ? [
              [
                readers.str(h.id),
                {
                  to: readers.str(h.stop.into[0].head),
                  at: readers.str(h.stop.from),
                  first: first(h.id),
                },
              ] as const,
            ]
          : []
      )
    );
    return (hid, date) => {
      const at = flowMonth(date, first(hid), day);
      for (let hops = 0; hops < 50; hops++) {
        // A cycle cannot occur, but do not trust that.
        const t = takers.get(hid);
        if (!t || flowMonth(date, t.first, day) < t.at) return {head: hid, at};
        hid = t.to;
      }
      return {head: hid, at};
    };
  }

  /**
   * Calculate the spends of each budget head, less the refunds, by month, in
   * the main currency.
   *
   * Each entry gives its own amount in the main currency (7a). If an entry
   * has no such amount, it counts as missing. Entries after a budget head
   * stopped count in the budget head that took over (3a, PR 2).
   *
   * @param ws - The workspace.
   * @param b - The budget.
   * @param main - The main currency, or null.
   * @param day - The month's day.
   * @returns For each `head|month`, the amount and the number of missing
   *   amounts.
   * @throws Malformed if a field has an incorrect type.
   */
  private spentInMain(
    ws: Workspace,
    b: Budget,
    main: string | null,
    day: Day
  ): Map<string, {n: number; missing: number}> {
    const out = new Map<string, {n: number; missing: number}>();
    const heads = new Map(b.heads.map(h => [readers.str(h.id), h]));
    const countsIn = this.countsIn(ws, b, day);
    // All are in the main currency, thus there is nothing to calculate.
    if (!b.heads.some(h => h.currency !== main)) return out;
    for (const e of ws.liveEntries()) {
      if (!['spend', 'refund', 'emi'].includes(e.type)) continue;
      for (const [hb, n] of headEffects(e.type, e.fields)) {
        const h0 = wire.hex(hb);
        if (!heads.has(h0)) continue;
        const {head: hid, at} = countsIn(h0, readers.str(e.fields.date));
        const h = heads.get(hid);
        // Do this check before all lookups (review C.4.3).
        if (!h || h.currency === main) continue;
        const acct = e.fields.account
          ? this.accountCurrency(ws, readers.bytes(e.fields.account))
          : undefined;
        const v =
          e.type !== 'emi' && acct
            ? inMain(
                acct,
                main,
                readers.num(e.fields.amount),
                e.fields.amount_main
              )
            : 0;
        const k = `${hid}|${monthName(at, day)}`;
        const x = out.get(k) ?? {n: 0, missing: 0};
        if (v) x.n += Math.sign(-n) * v;
        else x.missing += 1;
        out.set(k, x);
      }
    }
    return out;
  }

  /**
   * Show the month of a budget head, from a cell of the wide view (17a).
   *
   * @param hex - The ID of the workspace, as hex.
   * @param headId - The ID of the budget head, as hex.
   * @param name - The name of the month.
   * @param today - The date of today.
   * @returns The numbers of the month and the entries that count in it.
   * @throws Error if the month is not there.
   * @throws Malformed if a field has an incorrect type.
   */
  async headMonth(
    hex: string,
    headId: string,
    name: string,
    today = localDay()
  ): Promise<HeadMonthView> {
    const ws = await this.open(hex);
    const b = await this.budget(hex, today);
    const h = b.heads.find(x => x.id === headId);
    const m = h?.months.find(x => x.name === name);
    if (!h || !m) throw new Error('That month is not there any more');
    const day = monthDays(ws.record());
    const first = monthStart(
      readers.str(ws.entity('head', wire.fromHex(headId))!.fields.from),
      day
    );
    const entries = await this.headRows(
      hex,
      headId,
      today,
      (type, x) =>
        type !== 'move' &&
        monthName(flowMonth(readers.str(x.date), first, day), day) === name
    );
    return {
      head: {
        id: h.id,
        name: h.name,
        kind: h.kind,
        currency: h.currency,
        minor: h.minor,
      },
      name,
      start: m.start,
      given: m.given,
      movedIn: m.movedIn,
      movedOut: m.movedOut,
      carried: m.carried,
      spent: m.spent,
      refunded: m.refunded,
      handed: m.handed ?? 0,
      got: got(m),
      left: m.left,
      paused: !!m.paused,
      entries,
    };
  }

  // --- tags, pivots and saved views (step 6, part 2, version 24) -------------

  /**
   * List all the tags in use (9b).
   *
   * Each tag has the number of live entries that have it. The most used tag
   * is first.
   *
   * @param hex - The ID of the workspace, as hex.
   * @returns The tags, each with its count.
   * @throws Malformed if a field has an incorrect type.
   */
  async tags(hex: string): Promise<TagCount[]> {
    const ws = await this.open(hex);
    const out = new Map<string, number>();
    for (const e of ws.liveEntries())
      for (const t of readers.listOf(e.fields.tags ?? [], readers.str))
        out.set(t, (out.get(t) ?? 0) + 1);
    return [...out]
      .map(([tag, count]) => ({tag, count}))
      .toSorted((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  /**
   * Get the data for the page of a tag.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param tag - The tag.
   * @returns The tag, its entries with the newest first, and `mine`. `mine`
   *   is the number of these entries that you can change. A rename changes
   *   only those entries (9b).
   */
  async tagEntries(hex: string, tag: string): Promise<TagEntries> {
    const ws = await this.open(hex);
    const list = ws
      .liveEntries()
      .filter(e =>
        readers.listOf(e.fields.tags ?? [], readers.str).includes(tag)
      );
    const entries = list
      .map(e =>
        merged(this.entryJson(ws, e.type, e.id), {
          currency: this.accountCurrency(
            ws,
            readers.bytes(e.fields.account ?? e.fields.from)
          ),
        })
      )
      .toSorted(byDateDesc);
    return {tag, entries, mine: list.filter(e => this.mayRetag(ws, e)).length};
  }

  /**
   * Tell if you can change the tags of an entry.
   *
   * You can if your role can change that type of entry and its accounts are
   * open.
   *
   * @param ws - The workspace.
   * @param e - The entry.
   * @returns True if you can change the tags.
   */
  private mayRetag(
    ws: Workspace,
    e: {type: string; fields: wire.Fields}
  ): boolean {
    if (!rules.may(ws.state, this.userHex, e.type, 'update')) return false;
    const ctx = ws.context();
    return effects(e.type, e.fields).every(([a]) => {
      const m = ctx.member(a);
      return m
        ? !memberAccountClosed(m.fields, ctx.isMember(m.owner))
        : ws.entity('account', a)?.fields.closed !== true;
    });
  }

  /**
   * Rename a tag, or remove it, on each entry that you can change.
   *
   * If the new tag is already on an entry, the two tags merge. The other
   * entries keep the tag (9b). The changes go together, as a budget head that
   * the user gives to imported spends does.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param from - The tag to change.
   * @param to - The new tag, or null to remove the tag.
   * @returns `changed`, the number of entries that changed. Also `left`, the
   *   number of entries that keep the tag.
   * @throws ApiError if the device is offline.
   * @throws The error of the sync, if it is not an `offline` ApiError.
   * @throws Malformed if a field has an incorrect type.
   */
  async retag(
    hex: string,
    from: string,
    to: string | null
  ): Promise<{changed: number; left: number}> {
    this.needOnline();
    const ws = await this.ws(hex);
    let [changed, left] = [0, 0];
    for (const e of ws.liveEntries()) {
      const tags = readers.listOf(e.fields.tags ?? [], readers.str);
      if (!tags.includes(from)) continue;
      if (!this.mayRetag(ws, e)) {
        left += 1;
        continue;
      }
      const next = [
        ...new Set(
          tags.map(t => (t === from ? to : t)).filter((t): t is string => !!t)
        ),
      ];
      try {
        await this.write(hex, e.type, e.id, 'update', {tags: next}, false);
        changed += 1;
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        left += 1;
      }
    }
    await this.sync(hex).catch(e => {
      if (!(e instanceof ApiError && e.code === 'offline')) throw e;
    });
    return {changed, left};
  }

  /**
   * Add the amount in the main currency to a spend or a refund (version 24,
   * 15b).
   *
   * If the account of the entry is not in the main currency, but its budget
   * head is, the entry tells its amount in the main currency. That amount is
   * its amount for the budget head. An entry from an account in the main
   * currency has no such amount.
   *
   * @param ws - The workspace.
   * @param type - The type of the entry.
   * @param fields - The fields that change.
   * @param was - The fields before the change, or null for a new entry.
   * @returns The fields, with `amount_main` if it applies. If the account is
   *   in the main currency and the entry had `amount_main`, the result sets
   *   it to 0.
   * @throws Malformed if a field has an incorrect type.
   */
  protected withMain(
    ws: Workspace,
    type: string,
    fields: wire.Fields,
    was: wire.Fields | null = null
  ): wire.Fields {
    if (type !== 'spend' && type !== 'refund') return fields;
    const x = {...was, ...fields};
    const main = ws.record()?.currency;
    if (
      !x.head ||
      !x.account ||
      !main ||
      !(
        was === null ||
        ['account', 'head', 'amount_head'].some(k => k in fields)
      )
    )
      return fields;
    const acct = this.accountCurrency(ws, readers.bytes(x.account));
    if (acct === main)
      return was?.amount_main ? {...fields, amount_main: 0} : fields;
    return ws.entity('head', readers.bytes(x.head))?.fields.currency === main &&
      x.amount_head
      ? {...fields, amount_main: x.amount_head}
      : fields;
  }

  /**
   * Make a pivot (6a).
   *
   * A pivot has rows, columns and a figure, for a range of budget months.
   * It has the same filters as the Log. The amounts are by currency or in the
   * main currency (7a).
   *
   * The figures "spent", "how many", "came in" and "moved" count entries. The
   * figures "got", "left" and "over or under" come from the months of a
   * budget head, as the Budget calculates them. Thus only rows by group or by
   * budget head have them (7b). Also, only the group and the budget head
   * filters apply to them.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param q - The query: rows, cols, fig, in, range and the filters.
   * @param today - The date of today.
   * @returns The tables, the range, the currencies, the count of missing
   *   amounts and the options for the filters.
   * @throws Malformed if a field has an incorrect type.
   */
  async pivot(
    hex: string,
    q: Record<string, string | undefined>,
    today = localDay()
  ): Promise<PivotView> {
    const ws = await this.open(hex);
    const [rowsBy, colsBy, fig] = [
      pick(ROWS, q.rows),
      pick(COLS, q.cols),
      pick(FIGURES, q.fig),
    ];
    const w = this.wsFields(ws, this.modelsIn(ws));
    const day = monthDays(w);
    const main = readers.optStr(w.currency) ?? null;
    const inMainCur = q.in === 'main' && !!main && fig !== 'count';
    const r = resolveRange(
      q.range ?? null,
      monthName(monthStart(today, day), day)
    );
    const months = monthsIn(r.from, r.to);
    const cols = [...new Set(months.map(m => colOf(m, colsBy)))];
    const b = await this.budget(hex, today);
    const heads = new Map(b.heads.map(h => [readers.str(h.id), h]));
    /**
     * Get the group of a budget head.
     *
     * @param h - The ID of the budget head, as hex.
     * @returns The ID of the group, or an empty string.
     * @throws Malformed if a field has an incorrect type.
     */
    const groupOf = (h: string | undefined) =>
      h ? (readers.optStr(heads.get(h)?.group) ?? '') : '';
    const countsIn = this.countsIn(ws, b, day);
    const firstDay = this.headFrom(ws);
    /**
     * Get the first day of a budget head, or "" if it has none.
     *
     * @param h - The ID of the budget head, as hex.
     * @returns The first day.
     */
    const fromOf = (h: string) => {
      try {
        return firstDay(h);
      } catch {
        return '';
      }
    };
    const creators = new Map(
      ['spend', 'refund', 'emi', 'income', 'transfer'].map(t => [
        t,
        ws.creators(t),
      ])
    );
    const ctx = ws.context();
    // Find the owner of each account one time only (review C.4.3).
    const owners = new Map<string, string>();
    const facts: Fact[] = [];
    // These are the currencies that the pivot counts, before it adds them up
    // in the main currency.
    const seen = new Set<string>();
    let missing = 0;
    if (BUDGET_FIGURES.includes(fig)) {
      const a = await this.analytics(hex, r.key, today);
      if (rowsBy === 'group' || rowsBy === 'head') {
        for (const h of a.heads) {
          if ((q.head && h.id !== q.head) || (q.group && h.group !== q.group))
            continue;
          readers.listOf(a.months, readers.str).forEach((m, i) => {
            const c = h.cells[i];
            if (!c) return;
            let n: number | null =
              fig === 'got' ? c.got : fig === 'left' ? c.left : c.got - c.spent;
            seen.add(h.currency);
            if (inMainCur) {
              const x = h.main[i]!;
              n =
                h.currency === main
                  ? n
                  : fig === 'got'
                    ? x.got
                    : fig === 'over'
                      ? x.got === null
                        ? null
                        : x.got - x.spent
                      : h.rate
                        ? Math.round(c.left * h.rate)
                        : null;
              if (n === null) {
                missing += 1;
                return;
              }
              missing += fig === 'over' ? x.missing : 0;
            }
            facts.push({
              rows: [rowsBy === 'group' ? h.group : h.id],
              col: colOf(m, colsBy),
              currency: inMainCur ? main : h.currency,
              n,
              src: h.id,
              month: m,
            });
          });
        }
      }
    } else {
      const kinds =
        fig === 'spent'
          ? ['spend', 'refund', 'emi']
          : fig === 'in'
            ? ['income']
            : fig === 'moved'
              ? ['transfer']
              : ['spend', 'refund', 'emi', 'income', 'transfer'];
      const inRange = new Set(months);
      for (const e of ws.liveEntries()) {
        if (!kinds.includes(e.type) || (e.type === 'emi' && !emiPaid(e.fields)))
          continue;
        const x = e.fields;
        // Count as the Budget does (review A.5). An entry with an early date
        // counts in the first month of its budget head. An entry on a stopped
        // budget head counts in the budget head that took over.
        // One map of first days, not two lookups for each entry (review
        // C.4.10).
        const counted =
          x.head && fromOf(wire.hex(readers.bytes(x.head)))
            ? countsIn(wire.hex(readers.bytes(x.head)), readers.str(x.date))
            : undefined;
        const month = monthName(
          counted?.at ?? monthStart(readers.str(x.date), day),
          day
        );
        if (!inRange.has(month)) continue;
        const head = x.head
          ? (counted?.head ??
            countsIn(wire.hex(readers.bytes(x.head)), readers.str(x.date)).head)
          : undefined;
        const accounts = (
          e.type === 'transfer' ? [x.from, x.to] : [x.account]
        ).map(y => wire.hex(readers.bytes(y)));
        if (
          (q.head && head !== q.head) ||
          (q.group && groupOf(head) !== q.group) ||
          (q.account && !accounts.includes(q.account)) ||
          (q.tag && !tagsOf(x).includes(q.tag))
        )
          continue;
        /**
         * Get the owner of an account, from `owners` if it is there.
         *
         * @param a - The ID of the account, as hex.
         * @returns The ID of the owner as hex, or `home`.
         */
        const owner = (a: string) =>
          owners.get(a) ??
          (owners.set(
            a,
            (m => (m ? wire.hex(m.owner) : 'home'))(ctx.member(wire.fromHex(a)))
          ),
          owners.get(a)!);
        const rows =
          rowsBy === 'group'
            ? [groupOf(head)]
            : rowsBy === 'head'
              ? [head ?? '']
              : rowsBy === 'account'
                ? accounts
                : rowsBy === 'recorded'
                  ? [
                      wire.hex(
                        creators.get(e.type)?.get(wire.hex(e.id))?.author ??
                          new Uint8Array()
                      ),
                    ]
                  : rowsBy === 'whose'
                    ? e.type === 'income'
                      ? [wire.hex(readers.bytes(x.whose))]
                      : accounts.map(owner)
                    : tagsOf(x).length
                      ? tagsOf(x)
                      : [''];
        const fromCur =
          this.accountCurrency(ws, wire.fromHex(accounts[0])) ?? '';
        let [n, currency, inMainN]: [number, string, number | null] = [
          1,
          '',
          null,
        ];
        if (fig === 'count') {
          [n, currency] = [1, ''];
        } else if (e.type === 'income') {
          [n, currency, inMainN] = [
            readers.num(x.amount),
            fromCur,
            inMain(fromCur, main, readers.num(x.amount), x.amount_main) || null,
          ];
        } else if (e.type === 'transfer') {
          const toCur =
            this.accountCurrency(ws, wire.fromHex(accounts[1])) ?? '';
          [n, currency] = [readers.num(x.amount), fromCur];
          inMainN = entryInMain('transfer', x, fromCur, main, toCur) || null;
        } else {
          const hc = head
            ? (readers.optStr(heads.get(head)?.currency) ?? fromCur)
            : fromCur;
          const sign = e.type === 'refund' ? -1 : 1;
          const own = readers.optNum(x.amount_head) || readers.num(x.amount);
          [n, currency] = [sign * (head ? own : readers.num(x.amount)), hc];
          const m = entryInMain(
            e.type,
            x,
            fromCur,
            main,
            head ? hc : undefined
          );
          inMainN = m ? sign * m : null;
        }
        if (currency) seen.add(currency);
        if (inMainCur) {
          if (inMainN === null) {
            missing += 1;
            continue;
          }
          [n, currency] = [inMainN, main];
        }
        facts.push({rows, col: colOf(month, colsBy), currency, n});
      }
    }
    const tables = pivotTables(facts, cols, fig === 'left');
    /**
     * Get the label of a row.
     *
     * @param k - The key of the row.
     * @returns The label.
     * @throws Malformed if a field has an incorrect type.
     */
    const name = (k: string): string => {
      if (rowsBy === 'group')
        return k
          ? (b.groups.find(g => g.id === k)?.name ?? 'A group')
          : 'No budget head';
      if (rowsBy === 'head')
        return k
          ? (heads.get(k)?.name ??
              readers.optStr(ws.entity('head', wire.fromHex(k))?.fields.name) ??
              'A budget head')
          : 'No budget head';
      if (rowsBy === 'account')
        return this.accountName(ws, wire.fromHex(k)) ?? 'An account';
      if (rowsBy === 'tag') return k ? `#${k}` : 'No tag';
      if (k === 'home') return readers.optStr(w.name) ?? 'Home';
      return k === this.userHex
        ? 'You'
        : (readers.optStr(ws.entity('profile', wire.fromHex(k))?.fields.name) ??
            'A member');
    };
    const order =
      rowsBy === 'group'
        ? b.groups.map(g => readers.str(g.id))
        : rowsBy === 'head'
          ? [...heads.keys()]
          : [];
    /**
     * Get the position of a row in the sequence of groups or budget heads.
     *
     * @param k - The key of the row.
     * @returns The position. An empty key goes last. A key that is not in
     *   the sequence gives -1.
     */
    const rank = (k: string) =>
      k === '' ? 1e9 : order.includes(k) ? order.indexOf(k) : -1;
    for (const t of tables) {
      t.rows.sort(
        (x, y) =>
          rank(x.key) - rank(y.key) ||
          (order.length
            ? 0
            : Math.abs(y.total ?? 0) - Math.abs(x.total ?? 0)) ||
          x.key.localeCompare(y.key)
      );
    }
    const shown = tables.map(t => ({
      currency: t.currency,
      foot: t.foot,
      minor: t.currency ? minorUnits(t.currency) : 0,
      rows: t.rows.map(x =>
        merged(x, {
          label: name(x.key),
          colour:
            rowsBy === 'group'
              ? (readers.optStr(b.groups.find(g => g.id === x.key)?.colour) ??
                null)
              : null,
        })
      ),
    }));
    shown.sort((x, y) =>
      x.currency === main
        ? -1
        : y.currency === main
          ? 1
          : x.currency.localeCompare(y.currency)
    );
    const accounts = new Set<string>();
    for (const e of ws.liveEntries())
      for (const [a] of effects(e.type, e.fields)) accounts.add(wire.hex(a));
    return {
      rows: rowsBy,
      cols: colsBy,
      fig,
      in: inMainCur ? 'main' : '',
      range: r.key,
      from: r.from,
      to: r.to,
      cols_: cols,
      main,
      mainMinor: main ? minorUnits(main) : 2,
      missing,
      tables: shown,
      currencies: [...seen].toSorted(),
      blank:
        BUDGET_FIGURES.includes(fig) && rowsBy !== 'group' && rowsBy !== 'head',
      options: {
        groups: b.groups.map(g => ({id: g.id, name: g.name})),
        heads: b.heads.map(h => ({
          id: h.id,
          name: h.name,
          group: h.group,
        })),
        accounts: [...accounts]
          .map(a => ({
            id: a,
            name: this.accountName(ws, wire.fromHex(a)) ?? 'An account',
          }))
          .toSorted((x, y) => x.name.localeCompare(y.name)),
        tags: (await this.tags(hex)).map(t => t.tag),
      },
    };
  }

  /**
   * List the saved views that you can see (8, 18b).
   *
   * These are your saved views, and the saved views that are shared with all
   * persons, with your role or with you.
   *
   * @param hex - The ID of the workspace, as hex.
   * @returns The saved views. `may` is true if you can change or delete the
   *   saved view. Its maker can, and for a shared saved view, each earner can.
   *   `copy` is true if you can keep saved views of your own.
   */
  async views(hex: string): Promise<SavedView[]> {
    const ws = await this.open(hex);
    const me = this.userHex;
    const role = ws.state.members.get(me)?.role;
    const mayKeep = rules.may(ws.state, me, 'view', 'create');
    const earner = rules.isEarner(ws.state, me);
    const sql = rules.may(ws.state, me, 'console', 'create');
    return ws
      .entities('view')
      .map(v => {
        const x = v.fields;
        const by = wire.hex(readers.bytes(x.made_by));
        const mine = by === me;
        const sees =
          mine ||
          x.who === 'all' ||
          (x.who === 'roles' &&
            readers.listOf(x.roles ?? [], readers.str).includes(role ?? '')) ||
          (x.who === 'members' &&
            readers
              .listOf(x.members ?? [], readers.bytes)
              .some(m => wire.hex(m) === me));
        if (!sees) return null;
        return {
          id: wire.hex(v.id),
          name: readers.str(x.name, 'name'),
          path: readers.str(x.path, 'path'),
          query: readers.str(x.query, 'query'),
          who: readers.str(x.who, 'who'),
          roles: readers.listOf(x.roles ?? [], readers.str),
          members: readers.listOf(x.members ?? [], readers.bytes).map(wire.hex),
          by,
          byName: mine
            ? 'You'
            : (readers.optStr(
                ws.entity('profile', readers.bytes(x.made_by))?.fields.name
              ) ?? 'A member'),
          mine,
          may:
            rules.may(ws.state, me, 'view', 'update') &&
            (mine || earner) &&
            (x.path !== SQL_PATH || sql),
          copy: mayKeep && !mine && (x.path !== SQL_PATH || sql),
          vars: readers.listOf(x.vars ?? [], readViewVar),
          roleNames: readers
            .listOf(x.roles ?? [], readers.str)
            // Show a custom role by its name (review C.1.22).
            .map(r => this.roleName(ws, r)),
        };
      })
      .filter(v => v !== null)
      .toSorted(
        (a, b) =>
          Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name)
      );
  }

  /**
   * Save a new saved view, or a changed one.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the saved view as hex, or null for a new one.
   * @param v - The saved view. `who` tells who sees it: `me`, `all`, `roles`
   *   (the IDs of the roles) or `members` (the IDs of the users, as hex).
   * @returns The ID of the saved view, as hex.
   * @throws ApiError if the device is offline.
   */
  async saveView(
    hex: string,
    id: string | null,
    v: {
      name: string;
      path: string;
      query: string;
      who: string;
      roles?: string[];
      members?: string[];
      vars?: ViewVar[];
    }
  ): Promise<string> {
    this.needOnline();
    const ws = await this.ws(hex);
    const vid = id ? wire.fromHex(id) : f.newId();
    const was = id ? ws.entity('view', vid)?.fields : undefined;
    const fields: wire.Fields = {
      name: v.name.trim(),
      path: v.path,
      query: v.query,
      who: v.who,
    };
    const roles = v.who === 'roles' ? (v.roles ?? []) : [];
    const members =
      v.who === 'members'
        ? (v.members ?? [])
            .map(wire.fromHex)
            .filter(m => rules.isMember(ws.state, wire.hex(m)))
        : []; // A member who left goes out of the list (review A.27).
    // If all of them left, only the maker sees the saved view.
    if (v.who === 'members' && !members.length) fields.who = 'me';
    // A field stays after it is set one time.
    if (roles.length || was?.roles) fields.roles = roles;
    if (members.length || was?.members) fields.members = members;
    if (v.path === SQL_PATH && (v.vars?.length || was?.vars))
      fields.vars = (v.vars ?? []).map((x): wire.Fields =>
        x.default
          ? {name: x.name, type: x.type, default: x.default}
          : {name: x.name, type: x.type}
      );
    if (!id) fields.made_by = wire.fromHex(this.userHex);
    await this.write(hex, 'view', vid, id ? 'update' : 'create', fields);
    return wire.hex(vid);
  }

  /**
   * Delete a saved view.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the saved view, as hex.
   * @throws ApiError if the device is offline.
   */
  deleteView(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'view', wire.fromHex(id), 'delete', {});
  }

  // --- the SQL console (step 6, part 4, version 26) --------------------------

  /**
   * Make a read-only copy of the data that you can see, for the SQL console.
   *
   * The copy has the tables of the database export (14a, 1a, 9b). The engine
   * gives it to the web worker of the console as bytes. The copy is only in
   * the memory of that web worker (8a). Each person who sees a saved query
   * gets a copy to run the query on (19a).
   *
   * @param hex - The ID of the workspace, as hex.
   * @param today - The date of today.
   * @returns The bytes, the time of the copy, the tables, the snippets, and
   *   true if the user can use the console.
   */
  async consoleCopy(
    hex: string,
    today = localDay()
  ): Promise<{
    bytes: Uint8Array;
    made: number;
    tables: ConsoleTable[];
    snippets: Snippet[];
    console: boolean;
  }> {
    const ws = await this.open(hex);
    const {tables} = await this.exportTables(hex, today);
    return {
      bytes: this.tablesFile(tables),
      made: Date.now(),
      tables: tables.map(t => {
        const spec = specOf(t.name)!;
        return {
          name: t.name,
          about: spec.about,
          columns: spec.columns.map(c => ({
            name: c.name,
            type: c.type,
            about: c.about,
            samples: samples(t, c.name),
          })),
        };
      }),
      snippets: this.snippetsOf(ws),
      console: rules.may(ws.state, this.userHex, 'console', 'create'),
    };
  }

  /**
   * Get only the snippets, after a save of a snippet.
   *
   * This does not make all the copy again (review C.4.9).
   *
   * @param hex - The ID of the workspace, as hex.
   * @returns The snippets.
   */
  async snippets(hex: string): Promise<Snippet[]> {
    return this.snippetsOf(await this.open(hex));
  }

  /**
   * Get the snippets of a workspace, in the sequence of their names.
   *
   * @param ws - The workspace.
   * @returns The snippets.
   */
  private snippetsOf(ws: Workspace): Snippet[] {
    return ws
      .entities('snippet')
      .map(x => ({
        id: wire.hex(x.id),
        name: readers.str(x.fields.name, 'name'),
        sql: readers.str(x.fields.sql, 'sql'),
        by: wire.hex(readers.bytes(x.fields.made_by)),
      }))
      .toSorted((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Save a new snippet, or a changed one (12).
   *
   * Each member who has the console can do this.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the snippet as hex, or null for a new one.
   * @param name - The name of the snippet.
   * @param sql - The SQL of the snippet.
   * @returns The ID of the snippet, as hex.
   * @throws ApiError if the device is offline.
   * @throws Refused if another snippet has that name.
   */
  async saveSnippet(
    hex: string,
    id: string | null,
    name: string,
    sql: string
  ): Promise<string> {
    this.needOnline();
    const ws = await this.ws(hex);
    const n = name.trim();
    if (
      ws
        .entities('snippet')
        .some(x => x.fields.name === n && wire.hex(x.id) !== id)
    )
      throw new Refused('A snippet with that name exists.', 'name_taken');
    const sid = id ? wire.fromHex(id) : f.newId();
    await this.write(
      hex,
      'snippet',
      sid,
      id ? 'update' : 'create',
      id ? {name: n, sql} : {name: n, sql, made_by: wire.fromHex(this.userHex)}
    );
    return wire.hex(sid);
  }

  /**
   * Delete a snippet.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the snippet, as hex.
   * @throws ApiError if the device is offline.
   */
  deleteSnippet(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'snippet', wire.fromHex(id), 'delete', {});
  }

  // --- exports (step 6, part 3, version 25) ----------------------------------
  // This device makes an export from the data that you can see (10a, 11a).
  // Only the record that an export was made goes to the server.

  /**
   * Make the plain tables of a CSV export, a database copy and the console
   * (1a, 3a).
   *
   * The tables hold names, not IDs. An ID column is last. Each amount is in
   * minor units, with its currency (part 4, 1a). CSV changes the amounts into
   * decimals.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param today - The date of today.
   * @returns The tables, and the template of the import.
   * @throws Malformed if a field has an incorrect type.
   */
  private async exportTables(
    hex: string,
    today: string
  ): Promise<{tables: Table[]; template: Table}> {
    const ws = await this.open(hex);
    const ctx = ws.context();
    const members = await this.members(hex);
    /**
     * Get the name of a member.
     *
     * @param u - The ID of the user as hex, or null.
     * @returns The name, "A member" if there is no name, or an empty string
     *   for null.
     * @throws Malformed if a field has an incorrect type.
     */
    const nameOf = (u: string | null) =>
      u
        ? (readers.optStr(members.find(m => m.userId === u)?.name) ??
          readers.optStr(ws.entity('profile', wire.fromHex(u))?.fields.name) ??
          'A member')
        : '';
    /**
     * Get the name, the currency and the minor units of an account.
     *
     * @param id - The ID of the account.
     * @returns The data of the account, empty data if the account is not
     *   there, or null if there is no ID.
     * @throws Malformed if a field has an incorrect type.
     */
    const acct = (id: Bytes | undefined) => {
      if (!id) return null;
      const a = ws.entity('account', id)?.fields ?? ctx.member(id)?.fields;
      return a
        ? {
            name: readers.str(a.name),
            currency: readers.str(a.currency),
            minor: readers.num(a.minor),
          }
        : {name: '', currency: '', minor: 2};
    };
    const b = await this.budget(hex, today);
    const groupName = new Map(
      b.groups.map(g => [readers.str(g.id), readers.str(g.name)])
    );
    const heads = new Map(b.heads.map(h => [readers.str(h.id), h]));
    // The keys are the columns of the schema (review C.3.1).
    type Row = Record<string, ExportCell>;
    const accounts: Row[] = (await this.accounts(hex)).map(a => ({
      name: a.name,
      type: a.type,
      currency: a.currency,
      minor: a.minor,
      opening: a.opening,
      opened: a.opened,
      closed: a.closed ? 1 : 0,
      balance: a.balance,
      whose: 'Home',
      id: a.id,
    }));
    for (const a of await this.memberAccounts(hex))
      accounts.push({
        name: a.name,
        type: 'member',
        currency: a.currency,
        minor: minorUnits(readers.str(a.currency)),
        opened: a.opened,
        closed: a.closed ? 1 : 0,
        whose: a.ownerName ?? 'A member',
        id: a.id,
      });
    const creators = new Map(ENTRY_TYPES.map(t => [t, ws.creators(t)]));
    const entries: Row[] = [];
    const tags: Row[] = [];
    const template: ExportCell[][] = [];
    // The budget has no main currency of its own.
    const main = readers.optStr(ws.record()?.currency);
    const live = ws
      .liveEntries()
      .toSorted((x, y) =>
        readers.str(x.fields.date).localeCompare(readers.str(y.fields.date))
      );
    for (const e of live) {
      const x = e.fields;
      const id = wire.hex(e.id);
      const one = acct(readers.bytes(x.account ?? x.from));
      const other =
        e.type === 'transfer'
          ? acct(readers.bytes(x.to))
          : e.type === 'emi'
            ? acct(readers.bytes(x.loan))
            : null;
      const head = x.head
        ? heads.get(wire.hex(readers.bytes(x.head)))
        : undefined;
      const otherAmount =
        e.type === 'transfer'
          ? readers.optNum(x.amount_to) || readers.num(x.amount)
          : e.type === 'emi'
            ? readers.num(x.principal)
            : null;
      entries.push({
        kind: e.type,
        date: readers.str(x.date),
        account: one?.name ?? '',
        amount: readers.num(x.amount),
        currency: one?.currency ?? '',
        minor: one?.minor ?? 2,
        other_account: other?.name ?? null,
        other_amount: other && otherAmount !== null ? otherAmount : null,
        other_currency: other?.currency ?? null,
        head: readers.optStr(head?.name) ?? null,
        head_amount: head && x.amount_head ? readers.num(x.amount_head) : null,
        head_currency: readers.optStr(head?.currency) ?? null,
        main_amount: x.amount_main ? readers.num(x.amount_main) : null,
        main_currency: x.amount_main ? (main ?? null) : null,
        income_kind: readers.optStr(x.kind) ?? null,
        note: readers.optStr(x.note) ?? '',
        tags: readers.listOf(x.tags ?? [], readers.str).join(';'),
        recorded_by: nameOf(
          creators.get(e.type)?.get(id)
            ? wire.hex(creators.get(e.type)!.get(id)!.author)
            : null
        ),
        id,
      });
      for (const t of readers.listOf(x.tags ?? [], readers.str))
        tags.push({entry_id: id, tag: t});
      // Make the template of Import (3b). Each amount has the sign that the
      // account gave it. A transfer has two rows.
      /**
       * Add a row to the template of the import.
       *
       * @param a - The account.
       * @param n - The amount, with its sign.
       * @returns The new length of the template.
       * @throws Malformed if a field has an incorrect type.
       */
      const row = (a: typeof one, n: number) =>
        template.push([
          readers.str(x.date),
          decimal(n, a?.minor ?? 2),
          readers.optStr(x.note) ?? '',
          e.type,
          readers.optStr(head?.name) ?? '',
          a?.name ?? '',
          readers.listOf(x.tags ?? [], readers.str).join(';'),
        ]);
      if (e.type === 'spend') row(one, -readers.num(x.amount));
      else if (e.type === 'refund' || e.type === 'income')
        row(one, readers.num(x.amount));
      else if (e.type === 'transfer') {
        row(one, -readers.num(x.amount));
        row(other, otherAmount!);
      }
    }
    const groups: Row[] = b.groups.map(g => ({
      name: g.name,
      id: g.id,
    }));
    const headRows: Row[] = b.heads.map(h => ({
      group: groupName.get(h.group) ?? '',
      name: h.name,
      kind: h.kind,
      currency: h.currency,
      minor: h.minor,
      stopped: h.stopped ? 1 : 0,
      id: h.id,
    }));
    const day = monthDays(ws.record());
    const now = monthName(monthStart(today, day), day);
    const a = await this.analytics(
      hex,
      `${addMonths(now, -119)}..${now}`,
      today
    ); // Ten years, the maximum that a range holds.
    const months: Row[] = [];
    for (const h of a.heads) {
      readers.listOf(a.months, readers.str).forEach((m, i) => {
        const c = h.cells[i] as {
          got: number;
          spent: number;
          left: number;
        } | null;
        if (c)
          months.push({
            month: m,
            group: groupName.get(h.group) ?? '',
            head: h.name,
            currency: h.currency,
            minor: h.minor,
            got: c.got,
            spent: c.spent,
            left: c.left,
            head_id: h.id,
          });
      });
    }
    const people: Row[] = members.map(m => ({
      name: m.name ?? '',
      role: m.roleName ?? m.role,
      id: m.userId,
    }));
    const seen = new Set((await this.views(hex)).map(v => readers.str(v.id)));
    const changes = ws
      .history()
      .filter(c => c.entity_type !== 'view' || seen.has(wire.hex(c.entity_id)))
      .map((c): Row => ({
        at: new Date(c.client_time).toISOString(),
        who: nameOf(wire.hex(c.author)),
        kind: c.entity_type,
        action: c.action,
        record_id: wire.hex(c.entity_id),
      }));
    const used = new Set<string>();
    /**
     * Add the currencies of the rows of a table to `used`.
     *
     * @param table - The name of the table.
     * @param rows - The rows.
     */
    const take = (table: string, rows: Row[]) => {
      // Use each currency column: `currency`, or a name that ends in
      // `_currency`.
      const at = specOf(table)!
        .columns.map(c => c.name)
        .filter(c => c === 'currency' || c.endsWith('_currency'));
      for (const r of rows)
        for (const k of at)
          if (typeof r[k] === 'string' && r[k]) used.add(readers.str(r[k]));
    };
    take('entries', entries);
    take('accounts', accounts);
    take('heads', headRows);
    if (main) used.add(main);
    const currencies = [...used]
      .toSorted()
      .map((c): Row => ({currency: c, minor: minorUnits(c)}));
    return {
      tables: [
        tableOf('entries', entries),
        tableOf('accounts', accounts),
        tableOf('heads', headRows),
        tableOf('months', months),
        tableOf('groups', groups),
        tableOf('entry_tags', tags),
        tableOf('members', people),
        tableOf('currencies', currencies),
        tableOf('changes', changes), // This is 9b.
      ],
      template: {
        name: 'import',
        columns: ['date', 'amount', 'note', 'kind', 'head', 'account', 'tags'],
        rows: template,
      },
    };
  }

  /**
   * Make the JSON export: each record as you can see it, and its history (4b).
   *
   * The views of other members that the app does not show to you are not in
   * the records, and they are not in the history.
   *
   * @param hex - The workspace ID, as hex.
   * @param today - The day of the export.
   * @returns The export, as an object that JSON can hold.
   * @throws Malformed if a field has an incorrect type.
   */
  private async exportJson(hex: string, today: string) {
    const ws = await this.open(hex);
    const seen = new Set((await this.views(hex)).map(v => readers.str(v.id)));
    /**
     * Tell if a record is a view that the app does not show to you.
     *
     * @param type - The type of the record.
     * @param id - The ID of the record.
     * @returns `true` if the record is a view that you cannot see.
     */
    const hidden = (type: string, id: Bytes) =>
      type === 'view' && !seen.has(wire.hex(id));
    const names = new Map(
      (await this.members(hex)).map(m => [
        readers.str(m.userId),
        readers.nullable(readers.str)(m.name),
      ])
    );
    const records: Record<string, Array<Record<string, Plain>>> = {};
    for (const [type, list] of ws.records()) {
      for (const e of list)
        if (!hidden(type, e.id))
          (records[type] ??= []).push({
            id: wire.hex(e.id),
            ...fieldsJson(e.fields),
          });
    }
    const history = ws
      .history()
      .filter(c => !hidden(c.entity_type, c.entity_id))
      .map(c => ({
        seq: c.seq,
        at: new Date(c.client_time).toISOString(),
        by: wire.hex(c.author),
        by_name: names.get(wire.hex(c.author)) ?? null,
        type: c.entity_type,
        id: wire.hex(c.entity_id),
        action: c.action,
        fields: c.payload ? fieldsJson(wire.decode(c.payload)) : {},
      }));
    const w = ws.record();
    return {
      tallybound: 1,
      rules: RULES_VERSION,
      made: today,
      workspace: {
        id: hex,
        name: readers.optStr(w?.name) ?? 'Personal',
        kind: ws.state.kind,
      },
      records,
      history,
    };
  }

  /**
   * Make an export of the full workspace: CSV in a zip, JSON or a copy of the
   * database.
   *
   * The app records the export in the workspace (5a) and in your list (5c),
   * where your role lets you. If it cannot record the export, it makes the
   * file all the same.
   *
   * @param hex - The workspace ID, as hex.
   * @param kind - The format: "csv", "json" or "db".
   * @param today - The day of the export.
   * @returns The file: its name, its type and its bytes.
   * @throws Malformed if a field has an incorrect type.
   */
  async exportData(
    hex: string,
    kind: 'csv' | 'json' | 'db',
    today = localDay()
  ): Promise<{name: string; type: string; bytes: Uint8Array}> {
    const ws = await this.open(hex);
    const name = readers.optStr(ws.record()?.name) ?? 'Personal';
    let out: {name: string; type: string; bytes: Uint8Array};
    if (kind === 'json') {
      out = {
        name: fileName(name, today, 'json'),
        type: 'application/json',
        bytes: new TextEncoder().encode(
          JSON.stringify(await this.exportJson(hex, today), null, 1)
        ),
      };
    } else {
      const {tables, template} = await this.exportTables(hex, today);
      if (kind === 'csv') {
        const enc = new TextEncoder();
        const files = [
          ...tables
            .filter(t =>
              ['entries', 'accounts', 'heads', 'months'].includes(t.name)
            )
            .map(t => asDecimals(t, minorUnits)),
          template,
        ].map(t => ({name: `${t.name}.csv`, data: enc.encode(csv(t))}));
        out = {
          name: fileName(name, today, 'zip'),
          type: 'application/zip',
          bytes: zip(files, today),
        };
      } else {
        out = {
          name: fileName(name, today, 'sqlite'),
          type: 'application/vnd.sqlite3',
          bytes: this.tablesFile(tables),
        };
      }
    }
    // If the server does not accept the record, you still get the file.
    await this.recordExport(ws, kind, today).catch(() => {});
    return out;
  }

  /**
   * Make a database file of the plain tables in memory (1a).
   *
   * The copy for the SQL console of part 4 also uses this function.
   *
   * @param tables - The tables.
   * @returns The database file, as bytes.
   */
  private tablesFile(tables: Table[]): Uint8Array {
    return this.storage.fileOf(db => {
      // Use one transaction. Prepare one `insert` for each table, not one for
      // each row (review C.4.9).
      db.exec('begin');
      for (const t of tables) {
        db.exec(createSql(t));
        const st = db.prepare(
          `insert into "${t.name}" values (${t.columns.map(() => '?').join(',')})`
        );
        try {
          for (const r of t.rows) st.bind(r).stepReset();
        } finally {
          st.finalize();
        }
      }
      db.exec('commit');
    });
  }

  /**
   * Record an export in the workspace and in your list of exports.
   *
   * The record goes in the workspace only if your role lets you make it.
   * Your list is in your personal workspace. If you do not have a personal
   * workspace, the list does not get the record.
   *
   * @param ws - The workspace.
   * @param kind - The format of the export.
   * @param today - The day of the export.
   */
  private async recordExport(
    ws: Workspace,
    kind: string,
    today: string
  ): Promise<void> {
    const hex = wire.hex(ws.id);
    if (rules.may(ws.state, this.userHex, 'export', 'create'))
      await this.write(hex, 'export', f.newId(), 'create', {
        kind,
        day: today,
        made_by: wire.fromHex(this.userHex),
      });
    const ps = this.personalHex();
    if (!ps) return;
    const p = await this.open(ps);
    // The app reads only the last export of each workspace. Thus a new export
    // replaces the export before it, and the list stays small (review C.4.13).
    const mine = wire
      .fieldsList(p.record()?.my_exports ?? [])
      .filter(x => !wire.equal(readers.bytes(x.workspace), ws.id))
      .slice(1 - MY_EXPORTS_MAX);
    await this.write(
      ps,
      'workspace',
      p.id,
      p.existing('workspace', p.id).exists ? 'update' : 'create',
      {my_exports: [...mine, {workspace: ws.id, kind, day: today}]}
    );
  }

  /**
   * Make a CSV file of what a view shows (9a).
   *
   * The screens give the table, and this function gives the name of the file.
   * It does not record an export, because a view is not a backup (6a).
   *
   * @param name - The name to put in the name of the file.
   * @param t - The table: its `columns` and its `rows`.
   * @param today - The day of the export.
   * @returns The file: its name, its type and its bytes.
   */
  viewExport(
    name: string,
    t: Pick<Table, 'columns' | 'rows'>,
    today = localDay()
  ): {name: string; type: string; bytes: Uint8Array} {
    return {
      name: fileName(name, today, 'csv'),
      type: 'text/csv',
      bytes: new TextEncoder().encode(csv(t)),
    };
  }

  /**
   * Get the export status of a workspace, for Backups and for the reminder.
   *
   * The status has these items:
   * - The last export of this workspace, and the member who made it.
   * - Your last export of this workspace.
   * - Your snooze, or "off".
   * - The on and off setting of the reminder.
   * - The settings of automatic exports: the settings of the workspace and
   *   your settings (11 for the two).
   *
   * @param hex - The workspace ID, as hex.
   * @param today - The day to use as today.
   * @returns The status.
   * @throws Malformed if a column or a field has an incorrect type.
   */
  async exportStatus(hex: string, today = localDay()): Promise<ExportStatus> {
    const ws = await this.open(hex);
    const xs = ws
      .entities('export')
      .map(x => x.fields)
      .toSorted((a, c) => readers.str(a.day).localeCompare(readers.str(c.day)));
    const last = xs.at(-1);
    const ps = this.personalHex();
    const p = ps ? (await this.open(ps)).record() : undefined;
    /**
     * Find the items of a list in your personal workspace that are for this
     * workspace.
     *
     * @param list - The list, or undefined if there is no list.
     * @returns The items for this workspace.
     */
    const mineFor = (list: wire.Value | undefined) =>
      wire
        .fieldsList(list ?? [])
        .filter(x => wire.equal(readers.bytes(x.workspace), ws.id));
    const remind = mineFor(p?.export_remind)[0];
    const myAuto = mineFor(p?.my_auto_export)[0];
    const autoField = ws.record()?.auto_export;
    const auto = autoField === undefined ? undefined : wire.fields(autoField);
    const home = ws.state.kind === 'household';
    const start = monthStart(today, monthDays(ws.record()));
    const first =
      readers.optNum(
        ws.db.selectValue('select min(client_time) from changes')
      ) ?? Date.now();
    return {
      last: last
        ? {
            day: readers.str(last.day, 'day'),
            kind: readers.str(last.kind, 'kind'),
            by: wire.hex(readers.bytes(last.made_by)),
            byName:
              wire.hex(readers.bytes(last.made_by)) === this.userHex
                ? 'you'
                : (readers.optStr(
                    ws.entity('profile', readers.bytes(last.made_by))?.fields
                      .name
                  ) ?? 'a member'),
          }
        : null,
      mine: readers.optStr(mineFor(p?.my_exports).at(-1)?.day) ?? null,
      reminded: !home || rules.isEarner(ws.state, this.userHex),
      off: remind?.off === true,
      until: readers.optNum(remind?.until) ?? null,
      allOff: readers
        .listOf(p?.remind_off ?? [], readers.str)
        .includes('export'),
      auto: auto
        ? {every: readers.str(auto.every), to: readers.str(auto.to)}
        : {every: 'off', to: 'download'},
      myAuto: myAuto
        ? {every: readers.str(myAuto.every), to: readers.str(myAuto.to)}
        : {every: 'off', to: 'download'},
      mayAuto: rules.may(ws.state, this.userHex, 'workspace', 'update'),
      // This is for the sticker. If stickers are off, the app does not do the
      // remaining calculation (review C.1.22).
      backedUp: (await this.stickersOn()) && exportedSince(ws, start, today),
      // The reminder for this month came, if all these conditions apply:
      // - The app sends the reminder for this workspace.
      // - The workspace was there on the first day of the month.
      // - The export is not done.
      // - No snooze continues after now.
      // This is the same test that the reminder uses, so the two agree
      // (review C.2.7).
      due:
        this.exportReminded(
          ws,
          remind?.off === true ||
            readers.listOf(p?.remind_off ?? [], readers.str).includes('export')
        ) &&
        !exportedSince(ws, start) &&
        localDay(new Date(first)) <= start &&
        (readers.optNum(remind?.until) ?? 0) <= Date.now(),
    };
  }

  /**
   * Tell if the app sends you the export reminder of the month for this
   * workspace.
   *
   * The app sends it if all these conditions apply:
   * - The workspace has data for a backup.
   * - You are an earner in the workspace, or the workspace is yours.
   * - The reminder is not off (12a, 8a).
   *
   * The "due" of Backups and the reminders use this test (review C.2.7).
   *
   * @param ws - The workspace.
   * @param off - `true` if you set the reminder off.
   * @returns `true` if the app sends you the reminder.
   */
  protected exportReminded(ws: Workspace, off: boolean): boolean {
    if (
      off ||
      (ws.state.kind === 'household' && !rules.isEarner(ws.state, this.userHex))
    )
      return false;
    return ws.entities('account').length > 0 || ws.entities('head').length > 0;
  }

  /**
   * Snooze the reminder of this workspace until a time, or set it off or on.
   *
   * The setting is yours, and it applies on all your devices (7a).
   *
   * @param hex - The workspace ID, as hex.
   * @param v - A time in milliseconds to snooze until, "off" to set the
   *   reminder off, or null to set it on again.
   * @throws ApiError if you are offline.
   * @throws Error if you do not have a personal workspace.
   */
  async setExportRemind(hex: string, v: number | 'off' | null): Promise<void> {
    this.needOnline();
    const ps = this.personalHex();
    if (!ps) throw new Error('no personal workspace');
    const p = await this.open(ps);
    const id = wire.fromHex(hex);
    const rest = wire
      .fieldsList(p.record()?.export_remind ?? [])
      .filter(x => !wire.equal(readers.bytes(x.workspace), id));
    const next =
      v === null
        ? rest
        : [
            ...rest,
            v === 'off'
              ? {workspace: id, off: true}
              : {workspace: id, until: v},
          ];
    await this.write(
      ps,
      'workspace',
      p.id,
      p.existing('workspace', p.id).exists ? 'update' : 'create',
      {export_remind: next}
    );
  }

  /**
   * Keep the settings of automatic exports, for a subsequent version (13b).
   *
   * These are the settings of the workspace (for earners), or your settings
   * for the workspace.
   *
   * @param hex - The workspace ID, as hex.
   * @param v - How frequently to export, and where to put the export.
   * @param mine - `true` for your settings, `false` for the settings of the
   *   workspace.
   * @throws ApiError if you are offline.
   * @throws Error if `mine` is `true` and you do not have a personal workspace.
   */
  async setAutoExport(
    hex: string,
    v: {every: string; to: string},
    mine: boolean
  ): Promise<void> {
    this.needOnline();
    if (!mine) {
      const ws = await this.open(hex);
      await this.write(hex, 'workspace', ws.id, 'update', {
        auto_export: {every: v.every, to: v.to},
      });
      return;
    }
    const ps = this.personalHex();
    if (!ps) throw new Error('no personal workspace');
    const p = await this.open(ps);
    const id = wire.fromHex(hex);
    const rest = wire
      .fieldsList(p.record()?.my_auto_export ?? [])
      .filter(x => !wire.equal(readers.bytes(x.workspace), id));
    await this.write(
      ps,
      'workspace',
      p.id,
      p.existing('workspace', p.id).exists ? 'update' : 'create',
      {my_auto_export: [...rest, {workspace: id, every: v.every, to: v.to}]}
    );
  }

  // --- The projection and what-if (step 5, part 3, version 22) ---------------

  /**
   * Calculate the projection for the next 12 months (14a).
   *
   * With a draft, it starts at the month of the draft, and it shows live next
   * to the draft. Without a draft, it starts at this month, and it shows only
   * live (1a, PR 3).
   *
   * Monthly heads spend what they get. Long-term heads keep it.
   * For each month, the projection gives these items:
   * - The expected income, what the heads get, and what remains.
   * - The balance of each head at the end of the month.
   * For each target, it gives the month in which the head gets to the target.
   * It looks for this month up to ten years forward.
   *
   * @param hex - The workspace ID, as hex.
   * @param draft - The draft ID, as hex, or null for live only.
   * @param today - The day to use as today.
   * @returns The months, the heads and the targets, for live and the draft.
   * @throws Malformed if a field has an incorrect type.
   */
  async projection(
    hex: string,
    draft: string | null = null,
    today = localDay()
  ): Promise<ProjectionView> {
    const ws = await this.open(hex);
    const all = this.modelsIn(ws);
    const w0 = this.wsFields(ws, all);
    const day = monthDays(w0);
    const now = monthStart(today, day);
    let [from, live, planned, v]: [
      string,
      Model[],
      Model[] | null,
      Awaited<ReturnType<Engine['draft']>> | null,
    ] = [now, all, null, null];
    if (draft) {
      v = await this.draft(hex, draft, null, today);
      from = v.month;
      const d = ws.entity('draft', wire.fromHex(draft))!.fields;
      const made = d.live
        ? all.find(m => m.id === wire.hex(readers.bytes(d.live)))
        : undefined;
      if (made) [live, planned] = [all.slice(0, all.indexOf(made)), all];
      else {
        const fields = this.modelFields(v, this.draftHeads(ws, draft), false);
        const base = modelAt(all, from);
        planned = modelsOf([
          ...ws
            .entities('model')
            .map(e => ({id: wire.hex(e.id), fields: e.fields})),
          {
            id: 'draft',
            fields: {
              ...fields,
              draft: wire.fromHex(draft),
              ...(base ? {base: wire.fromHex(base.id)} : {}),
            },
          },
        ]);
      }
    }
    const starts = [from];
    while (starts.length < 120) starts.push(nextStart(starts.at(-1)!, day));
    const shown = starts.slice(0, 12);
    const b = await this.budget(hex, today);
    const main = readers.optStr(w0.currency) ?? null;
    const household = ws.state.kind === 'household';
    const home = b.heads
      .filter(h => h.kind === HOME_KIND && h.currency === main)
      .reduce((t, h) => t + (h.month?.given ?? 0), 0);
    const own = new Map(
      ws
        .entities('head')
        .filter(e => e.fields.kind !== HOME_KIND)
        .map(e => [wire.hex(e.id), e.fields])
    );
    /**
     * Calculate the rows, the balances and the targets for one list of models.
     *
     * @param models - The models of live, or the models with the draft.
     * @returns The rows, the balances and the targets.
     */
    const side = (models: Model[]) => {
      const months = this.allMonths(ws, today, true, models, starts.at(-1));
      const w = this.wsFields(ws, models);
      const rows = shown.map(s => {
        let given = home;
        for (const [hid, h] of own) {
          const m = months.get(hid)?.months.find(x => x.start === s);
          if (m)
            given +=
              h.currency === main
                ? m.given
                : (m.givenMain ?? headInMain(h, m.given));
        }
        const expected = household
          ? null
          : (readers.optNum(
              wire
                .fieldsList(w.expected ?? [])
                .findLast(x => readers.str(x.from) <= s)?.amount
            ) ?? null);
        return {
          given,
          expected,
          left: expected === null ? null : expected - given,
        };
      });
      const balances = new Map(
        [...own.keys()].map(hid => [
          hid,
          shown.map(
            s => months.get(hid)?.months.find(x => x.start === s)?.left ?? null
          ),
        ])
      );
      const targets = new Map(
        [...own]
          .filter(([, h]) => h.kind === 'target')
          .map(([hid]) => {
            const list = (months.get(hid)?.months ?? []).filter(
              m => m.start >= now
            );
            const hit = list.find(
              m => (m.target ?? 0) > 0 && m.put >= m.target!
            );
            const short = list.find(m => m.ask === 'short');
            const stopped = months.get(hid)?.stop;
            return [
              hid,
              stopped && !stopped.open
                ? {stopped: monthName(stopped.from, day)}
                : hit
                  ? {reached: hit.name, target: hit.target}
                  : short
                    ? {short: short.name, need: short.need}
                    : {later: true},
            ];
          })
      );
      return {rows, balances, targets};
    };
    const a = side(live);
    const z = planned ? side(planned) : null;
    const heads = [...own]
      .filter(
        ([hid]) =>
          a.balances.get(hid)!.some(x => x !== null) ||
          z?.balances.get(hid)!.some(x => x !== null)
      )
      .map(([hid, h]) => ({
        id: hid,
        name: readers.str(h.name, 'name'),
        kind: readers.str(h.kind, 'kind'),
        currency: readers.str(h.currency, 'currency'),
        minor: readers.num(h.minor, 'minor'),
        group: wire.hex(readers.bytes(h.group)),
        live: a.balances.get(hid),
        draft: z?.balances.get(hid) ?? null,
      }));
    return {
      from,
      name: monthName(from, day),
      currency: main,
      minor: main ? minorUnits(main) : 2,
      household,
      draft: v ? {id: draft, reason: v.reason, live: !!v.live} : null,
      months: shown.map((s, i) => ({
        start: s,
        name: monthName(s, day),
        live: a.rows[i],
        draft: z?.rows[i] ?? null,
      })),
      heads,
      groups: ws
        .entities('group')
        .map(g => ({id: wire.hex(g.id), name: readers.str(g.fields.name)})),
      targets: heads
        .filter(h => h.kind === 'target')
        .map(h => ({
          id: h.id,
          name: h.name,
          currency: h.currency,
          minor: h.minor,
          live: a.targets.get(h.id),
          draft: z?.targets.get(h.id) ?? null,
        })),
    };
  }

  /**
   * Get the scenarios of what-if (15a), and "Now" (5a, PR 3).
   *
   * "Now" has the expected income this month. It also has what each head and
   * each group gets this month, in the main currency (8a).
   * For each scenario, the app calculates the amount of each place from the
   * income of the scenario. It also calculates what remains.
   *
   * @param hex - The workspace ID, as hex.
   * @param today - The day to use as today.
   * @returns The scenarios, "Now", and the heads, groups and accounts that a
   *   place can use.
   * @throws Malformed if a field has an incorrect type.
   */
  async scenarios(hex: string, today = localDay()): Promise<ScenariosView> {
    const ws = await this.open(hex);
    const b = await this.budget(hex, today);
    const w = this.wsFields(ws);
    const main = readers.optStr(w.currency) ?? null;
    const now = this.nowPlaces(ws, b, main);
    /**
     * Find the name of a head, a group or an account.
     *
     * @param k - The type of the record.
     * @param id - The ID of the record, as hex.
     * @returns The name, or null if the record has no name.
     * @throws Malformed if a field has an incorrect type.
     */
    const name = (k: string, id: string) =>
      readers.optStr(ws.entity(k, wire.fromHex(id))?.fields.name) ?? null;
    const list = ws.entities('scenario').map(({id, fields: s}) => {
      const places = placeAmounts(
        readers.num(s.income),
        wire.fieldsList(s.places).map(placeOut)
      );
      const total = places.reduce((t, p) => t + p.n, 0);
      return {
        id: wire.hex(id),
        name: readers.str(s.name, 'name'),
        income: readers.num(s.income, 'income'),
        places: places.map(p => ({...p, name: name(p.kind, p.id)})),
        total,
        left: readers.num(s.income) - total,
      };
    });
    const created = ws.creators('scenario');
    list.sort(
      (x, y) =>
        (created.get(x.id)?.seq ?? Infinity) -
        (created.get(y.id)?.seq ?? Infinity)
    );
    return {
      currency: main,
      minor: main ? minorUnits(main) : 2,
      household: ws.state.kind === 'household',
      now,
      scenarios: list,
      heads: b.heads
        .filter(h => h.kind !== HOME_KIND && !h.stopped)
        .map(h => ({id: h.id, name: h.name, group: h.group})),
      groups: b.groups
        .filter(g => g.heads.some(h => h.kind !== HOME_KIND && !h.stopped))
        .map(g => ({id: g.id, name: g.name})),
      accounts: ws
        .entities('account')
        .filter(x => !LOAN_TYPES.includes(readers.str(x.fields.type)))
        .map(x => ({id: wire.hex(x.id), name: readers.str(x.fields.name)})),
    };
  }

  /**
   * Get this month as it is: the expected income, and what each head and each
   * group gets in the main currency.
   *
   * @param ws - The workspace.
   * @param b - The budget.
   * @param main - The main currency, or null if there is none.
   * @returns The income, and the sums for each head and for each group.
   * @throws Malformed if a field has an incorrect type.
   */
  private nowPlaces(
    ws: Workspace,
    b: Budget,
    main: string | null
  ): {
    income: number;
    head: Record<string, number>;
    group: Record<string, number>;
  } {
    const w = this.wsFields(ws);
    const start = b.month?.start ?? '';
    const income =
      readers.optNum(
        wire
          .fieldsList(w.expected ?? [])
          .findLast(x => readers.str(x.from) <= start)?.amount
      ) ?? 0;
    const head: Record<string, number> = {};
    const group: Record<string, number> = {};
    for (const h of b.heads) {
      if (h.kind === HOME_KIND || h.stopped || !h.month) continue;
      const n =
        h.currency === main
          ? h.month.given
          : (h.month.givenMain ?? headInMain(h, h.month.given));
      head[h.id] = n;
      const g = readers.str(h.group, 'group');
      group[g] = (group[g] ?? 0) + n;
    }
    return {income, head, group};
  }

  /**
   * Make a new scenario (5a, PR 3): a copy of "Now", with a place for each
   * group.
   *
   * A workspace can have a maximum of three scenarios (15a).
   *
   * @param hex - The workspace ID, as hex.
   * @param today - The day to use as today.
   * @returns The ID of the new scenario, as hex.
   * @throws Error if the workspace has three scenarios.
   * @throws Malformed if a field has an incorrect type.
   */
  async newScenario(hex: string, today = localDay()): Promise<string> {
    const ws = await this.open(hex);
    const list = ws.entities('scenario');
    if (list.length >= 3) throw new Error('Three at most: delete one first');
    const b = await this.budget(hex, today);
    const now = this.nowPlaces(
      ws,
      b,
      readers.optStr(this.wsFields(ws).currency) ?? null
    );
    const id = f.newId();
    const names = new Set(list.map(s => s.fields.name));
    let n = list.length + 1;
    while (names.has(`Scenario ${n}`)) n++;
    await this.write(hex, 'scenario', id, 'create', {
      name: `Scenario ${n}`,
      income: now.income,
      places: Object.entries(now.group).map(([g, amount]) => ({
        group: wire.fromHex(g),
        amount,
      })),
    });
    return wire.hex(id);
  }

  /**
   * Keep the changes to a scenario.
   *
   * @param hex - The workspace ID, as hex.
   * @param id - The scenario ID, as hex.
   * @param x - The name, the income and the places of the scenario. Each place
   *   is `{kind: "head" | "group" | "account", id, amount? | part? | rest?}`.
   */
  async saveScenario(
    hex: string,
    id: string,
    x: {name: string; income: number; places: Place[]}
  ): Promise<void> {
    await this.write(hex, 'scenario', wire.fromHex(id), 'update', {
      name: x.name,
      income: x.income,
      places: x.places.map(placeIn),
    });
  }

  /**
   * Remove a scenario.
   *
   * @param hex - The workspace ID, as hex.
   * @param id - The scenario ID, as hex.
   */
  async deleteScenario(hex: string, id: string): Promise<void> {
    await this.write(hex, 'scenario', wire.fromHex(id), 'delete', {});
  }

  /**
   * Make a draft from a scenario for "Make a draft from this" (15a, 7a, PR 3).
   *
   * The draft is for the next month, and it has the name of the scenario.
   * The amount of a group goes to its heads in proportion to what they get
   * now.
   * An account is not a budget head. What a target keeps is not an `amount`.
   * Thus the draft does not get these two types of place. The function gives
   * them in `skipped`, for the screen to tell.
   * The expected income of the scenario becomes the expected income of the
   * draft.
   *
   * @param hex - The workspace ID, as hex.
   * @param id - The scenario ID, as hex.
   * @param today - The day to use as today.
   * @returns The draft ID, as hex, and the names of the places that the draft
   *   does not get.
   * @throws Error if the scenario is not there, or if the month's day is not
   *   set.
   * @throws Malformed if a field has an incorrect type.
   */
  async draftFromScenario(
    hex: string,
    id: string,
    today = localDay()
  ): Promise<{draft: string; skipped: string[]}> {
    const ws = await this.open(hex);
    const s = ws.entity('scenario', wire.fromHex(id))?.fields;
    if (!s) throw new Error('That scenario is not here any more');
    const b = await this.budget(hex, today);
    if (!b.month) throw new Error("Set the month's day first");
    const main = readers.optStr(this.wsFields(ws).currency) ?? null;
    const now = this.nowPlaces(ws, b, main);
    const places = placeAmounts(
      readers.num(s.income),
      wire.fieldsList(s.places).map(placeOut)
    );
    const heads = b.heads.filter(h => h.kind !== HOME_KIND && !h.stopped);
    const want = new Map<string, number>();
    const skipped: string[] = [];
    for (const p of places) if (p.kind === 'head') want.set(p.id, p.n);
    for (const p of places) {
      if (p.kind === 'account')
        skipped.push(
          readers.optStr(
            ws.entity('account', wire.fromHex(p.id))?.fields.name
          ) ?? 'An account'
        );
      if (p.kind !== 'group') continue;
      const list = heads.filter(h => h.group === p.id && !want.has(h.id));
      /**
       * Get what a head gets now.
       *
       * @param h - The head.
       * @returns What the head gets now, or 0.
       */
      const weight = (h: {id: string}) => now.head[h.id] ?? 0;
      const sum = list.reduce((t, h) => t + weight(h), 0);
      const cut = split(
        p.n,
        list.map(h => ({member: readers.str(h.id), part: sum ? weight(h) : 1}))
      ); // review A.6
      for (const h of list) want.set(h.id, cut.get(h.id) ?? 0);
    }
    const month = readers.str(b.month.nextStart);
    const draft = await this.startDraft(
      hex,
      month,
      clip(readers.str(s.name), NAME_MAX),
      today
    );
    for (const [hid, n] of want) {
      const h = heads.find(x => x.id === hid);
      if (!h) continue;
      if (h.kind === 'target') {
        skipped.push(h.name);
        continue;
      }
      const num = readers.optNum;
      const [amt, amtMain, every] = [
        num(h.amount, 'amount'),
        num(h.amount_main, 'amount_main'),
        num(h.every, 'every'),
      ];
      // With no rate, a head in another currency cannot be converted. Leave
      // it out, and say so (review B.1.7).
      if (h.currency !== main && !(amt && amtMain && amtMain > 0)) {
        skipped.push(h.name);
        continue;
      }
      const inOwn = h.currency === main ? n : Math.round((n * amt!) / amtMain!);
      const amount =
        h.kind === 'yearly'
          ? inOwn * 12
          : h.kind === 'years'
            ? inOwn * 12 * (every || 2)
            : inOwn;
      const live = planAt(
        ws.entity('head', wire.fromHex(hid))!.fields,
        hid,
        this.modelsIn(ws),
        month
      );
      if (amount === live.amount) continue;
      await this.planHead(hex, draft, hid, {
        amount,
        ...(h.currency === main
          ? {}
          : {
              amount_main:
                h.kind === 'monthly'
                  ? n
                  : h.kind === 'yearly'
                    ? n * 12
                    : n * 12 * (every || 2),
            }),
      });
    }
    if (
      ws.state.kind !== 'household' &&
      readers.num(s.income) !== now.income &&
      readers.num(s.income) > 0
    )
      await this.editDraft(
        hex,
        draft,
        {expected: readers.num(s.income)},
        today
      );
    return {draft, skipped};
  }

  /**
   * Get the budget of a workspace.
   *
   * The budget has these items:
   * - The groups with their heads, the oldest first. Each head has its months
   *   (months.ts) and what it has, in the units of its currency.
   * - The sums of the books for each currency: what the accounts hold, the
   *   heads, and what remains. Each loan counts from the day that it was
   *   added (1a).
   * - The targets that wait for an answer: the oldest month first, then in
   *   the order of the Budget.
   *
   * The app keeps the budget until the records or the outbox of an open
   * workspace change. Thus the screen, its question and its stickers share
   * one budget (review C.4.2). Callers in the page get copies, by message.
   *
   * @param hex - The workspace ID, as hex.
   * @param today - The day to use as today.
   * @returns The budget.
   */
  async budget(hex: string, today = localDay()): Promise<Budget> {
    await this.open(hex);
    const key = `${today}|${[...this.workspaces].map(([h, w]) => `${h}:${w.version}:${w.appliedSeq}`).join(',')}`;
    const kept = this.budgets.get(hex);
    if (kept?.key === key) return kept.value;
    const value = this.workBudget(hex, today);
    this.budgets.set(hex, {key, value});
    value.catch(() => this.budgets.delete(hex));
    return value;
  }

  /**
   * Calculate the months of each budget head, with the models applied
   * (version 21).
   *
   * A head that stopped ends before its stop month. What it had then goes to
   * the heads that took its place, by their parts (1a, 2a in PR 2). Its
   * subsequent entries count in the first of these heads (3a). The subsequent
   * entries of a closed head stay there until a user picks a head for them.
   * If a head is not at zero when its close month has started, the close does
   * not occur (5). The head continues.
   *
   * @param ws - The workspace.
   * @param today - The day to use as today.
   * @param ahead - `true` to include the months after this month.
   * @param models - The models to apply.
   * @param until - The last month to include, if there is one.
   * @returns For each head ID: its fields, its months and its stop.
   * @throws Malformed if a field has an incorrect type.
   */
  protected allMonths(
    ws: Workspace,
    today: string,
    ahead = false,
    models = this.modelsIn(ws),
    until?: string
  ): Map<
    string,
    {fields: wire.Fields; months: Month[]; stop: HeadStop | null}
  > {
    const day = monthDays(ws.record());
    const now = monthStart(today, day);
    const flows = this.headFlows(ws);
    const heads = new Map(
      ws
        .entities('head')
        .map(e => [
          wire.hex(e.id),
          headWithModels(e.fields, wire.hex(e.id), models),
        ])
    );
    // What a head gets from a stopped head: the carry, and the entries that
    // count in this head.
    const extra = new Map<string, Flow[]>();
    /**
     * Add a flow to the extra flows of a head.
     *
     * @param hid - The head ID, as hex.
     * @param flow - The flow.
     */
    const add = (hid: string, flow: Flow) => {
      // Add to the list in place, not a new copy each time (review C.4.11).
      const list = extra.get(hid);
      if (list) list.push(flow);
      else extra.set(hid, [flow]);
    };
    const out = new Map<
      string,
      {fields: wire.Fields; months: Month[]; stop: HeadStop | null}
    >();
    /**
     * Calculate the months of one head from its flows and its extra flows.
     *
     * @param hid - The head ID, as hex.
     * @param h - The fields of the head.
     * @param stopAt - The stop month, if the head stops.
     * @returns The months of the head.
     */
    const run = (hid: string, h: wire.Fields, stopAt?: string) =>
      headMonths(
        readHeadDef(h, stopAt || undefined),
        [...(flows.get(hid) ?? []), ...(extra.get(hid) ?? [])],
        day,
        today,
        ahead,
        until
      );
    const byDate = [...heads]
      .filter(([, h]) => h.stop)
      .toSorted(([, a], [, b]) =>
        readers
          .str(wire.fields(a.stop).from)
          .localeCompare(readers.str(wire.fields(b.stop).from))
      );
    // A head that gives to another stopped head comes first, whatever the
    // dates, so that the taker reads what it got (review N2).
    const stopped = chainOrder(byDate, h =>
      wire
        .fieldsList(wire.fields(h.stop).into ?? [])
        .map(x => wire.hex(readers.bytes(x.head, 'head')))
    );
    for (const [hid, h] of stopped) {
      const s = wire.fields(h.stop, 'stop');
      const at = readers.str(s.from);
      const how = readers.str(s.how, 'how');
      const months = run(hid, h, at);
      const left = months.at(-1)?.left ?? 0;
      if (how === 'close' && left !== 0 && at <= now) {
        // The head is not at zero on the first day of its month, so it stays
        // open.
        out.set(hid, {
          fields: h,
          months: run(hid, h),
          stop: {from: at, how: 'close', open: true, left},
        });
        continue;
      }
      const stopInto = wire.fieldsList(s.into ?? []).map(x => ({
        head: wire.hex(readers.bytes(x.head)),
        part: readers.num(x.part),
      }));
      const cut = split(
        left,
        stopInto.map((x, i) => ({member: String(i), part: x.part}))
      ); // This uses the largest remainder: never a −1 (review A.6).
      const shares = stopInto.map((x, i) => ({
        ...x,
        n: cut.get(String(i)) ?? 0,
      }));
      for (const x of shares)
        if (x.n) add(x.head, {date: at, type: 'carry', n: x.n});
      const first = monthStart(readers.str(h.from), day);
      const later = [
        ...(flows.get(hid) ?? []),
        ...(extra.get(hid) ?? []).filter(flow => flow.type !== 'carry'),
      ]; // What came in to this head also continues, for chains (review A.11).
      for (const flow of later)
        if (stopInto.length && flowMonth(flow.date, first, day) >= at)
          add(stopInto[0].head, flow);
      out.set(hid, {
        fields: h,
        months,
        stop: {from: at, how, into: shares, left, started: at <= now},
      });
    }
    for (const [hid, h] of heads)
      if (!out.has(hid))
        out.set(hid, {fields: h, months: run(hid, h), stop: null});
    return out;
  }

  /**
   * Calculate the budget of a workspace. The `budget` method keeps the result.
   *
   * @param hex - The workspace ID, as hex.
   * @param today - The day to use as today.
   * @returns The budget.
   * @throws Malformed if a field has an incorrect type.
   */
  private async workBudget(hex: string, today: string) {
    const ws = await this.open(hex);
    const live = ws.liveEntries();
    const models = this.modelsIn(ws);
    const w = this.wsFields(ws, models);
    const day = monthDays(w);
    const flows = this.headFlows(ws);
    const thisMonth = monthStart(today, day);
    const answered = this.draftAnswers(ws);
    const all = this.allMonths(ws, today, false, models);
    /**
     * Find the name of a head.
     *
     * @param h - The head ID, as hex.
     * @returns The name, or null if the head has no name.
     * @throws Malformed if a field has an incorrect type.
     */
    const nameOf = (h: string) =>
      readers.optStr(ws.entity('head', wire.fromHex(h))?.fields.name) ?? null;
    const heads = ws.entities('head').map(({id, fields: own}) => {
      const hid = wire.hex(id);
      const {fields, months, stop} = all.get(hid)!;
      const now = months.findLast(m => m.start <= today) ?? months[0] ?? null;
      // Where a stopped head went, and what came in to this head from the heads
      // that stopped into it (version 21).
      const came = [...all].flatMap(([src, x]) => {
        const y = x.stop?.into?.find(z => z.head === hid);
        return x.stop && y
          ? [
              {
                head: src,
                name: nameOf(src),
                from: x.stop.from,
                fromName: monthName(x.stop.from, day),
                started: x.stop.started,
                n: y.n,
              },
            ]
          : [];
      });
      // The head as the model of this month plans it, and the last model from
      // this month forward that changes it ("From January", 10a).
      const {plans: _p, stop: _s, ...rest} = fields;
      const at =
        own.kind === HOME_KIND
          ? {}
          : planOnly(
              modelAt(
                models.filter(m => m.heads[hid]),
                thisMonth
              )?.heads[hid] ?? {}
            );
      const next = models.findLast(
        m => m.from >= thisMonth && m.changed.includes(hid)
      );
      const a = answered.get(hid);
      const out = headOut({
        ...rest,
        ...at,
        ...(at.shares ? {shares: own.shares} : {}),
      });
      // The code below sets this: the view of a Home head, and the holding of a
      // long-term head.
      const extra: HeadExtra = {};
      const view = merged(merged({id: hid}, out), {
        name: readers.str(out.name, 'name'),
        kind: readers.str(out.kind, 'kind'),
        currency: readers.str(out.currency, 'currency'),
        minor: readers.num(out.minor, 'minor'),
        group: readers.str(out.group, 'group'),
        household: readers.optStr(out.household, 'household'),
        months,
        month: now,
        balance: months.at(-1)?.left ?? 0,
        used: flows.has(hid),
        stop: stop
          ? {
              ...stop,
              name: monthName(stop.from, day),
              into: (stop.into ?? []).map(x => ({
                ...x,
                name: nameOf(x.head),
              })),
            }
          : null,
        stopped: !!stop && !stop.open && stop.from <= thisMonth,
        came,
        planned: next
          ? merged(
              merged(
                {
                  from: next.from,
                  name: monthName(next.from, day),
                  reason: next.reason,
                  note: readers.optStr(next.heads[hid].note) ?? null,
                },
                idsOut(planOnly(next.heads[hid]))
              ),
              next.heads[hid].shares
                ? {shares: sharesOut(wire.fieldsList(next.heads[hid].shares))}
                : {}
            )
          : null,
        answeredIn:
          a && a.month > thisMonth
            ? {draft: a.draft, reason: a.reason, name: monthName(a.month, day)}
            : null,
      });
      return Object.assign(view, extra);
    });
    for (const h of heads)
      if (h.kind === HOME_KIND && h.household)
        Object.assign(
          h,
          await this.homeHeadView(ws, {id: h.id, household: h.household}, today)
        );
    const household =
      ws.state.kind === 'household' ? this.homeCheck(ws, today) : null;
    const sums: Record<
      string,
      {inAccounts: number; heads: number; notYetGiven: number; loans: boolean}
    > = {};
    /**
     * Get the sums for a currency, and make them if they are not there.
     *
     * @param c - The currency.
     * @returns The sums for the currency.
     */
    const sum = (c: string) =>
      (sums[c] ??= {inAccounts: 0, heads: 0, notYetGiven: 0, loans: false});
    const moved = new Map<string, number>();
    for (const e of live) {
      for (const [a, n] of effects(e.type, e.fields)) {
        if (
          e.type === 'emi' &&
          emiPaid(e.fields) &&
          wire.equal(a, readers.bytes(e.fields.loan))
        )
          continue; // This is gone, because its head counts it.
        moved.set(wire.hex(a), (moved.get(wire.hex(a)) ?? 0) + n);
      }
    }
    for (const {id, fields: a} of ws.entities('account')) {
      const loan = LOAN_TYPES.includes(readers.str(a.type));
      sum(readers.str(a.currency)).inAccounts +=
        (loan ? 0 : readers.num(a.opening)) + (moved.get(wire.hex(id)) ?? 0);
      if (loan) sum(readers.str(a.currency)).loans = true;
    }
    // The money of a stopped head moved on to other heads (1a, PR 2).
    for (const h of heads) if (!h.stopped) sum(h.currency).heads += h.balance;
    for (const x of Object.values(sums)) x.notYetGiven = x.inAccounts - x.heads;
    const groups = ws.entities('group').map(({id, fields}) =>
      merged(merged({id: wire.hex(id)}, fields), {
        name: readers.str(fields.name, 'name'),
        heads: heads.filter(h => h.group === wire.hex(id)),
      })
    );
    const order = groups.flatMap(g => g.heads);
    // The app does not ask again about a target that has an answer in a draft
    // for a subsequent month (1a). The month of the question gets nothing (1b).
    const waiting = order
      .flatMap((h, i) =>
        h.months
          .filter(m => m.ask && !((answered.get(h.id)?.month ?? '') > m.start))
          .map(m => ({head: h.id, i, ...m}))
      )
      .toSorted((a, b) => a.start.localeCompare(b.start) || a.i - b.i);
    // The heads of your last spends and refunds, the newest first. Entries that
    // the app did not send yet (no creator yet) are yours, and they are the
    // newest.
    const creators = {
      spend: ws.creators('spend'),
      refund: ws.creators('refund'),
    };
    const made = live
      .filter(e => (e.type === 'spend' || e.type === 'refund') && e.fields.head)
      .map(e => ({
        head: wire.hex(readers.bytes(e.fields.head)),
        c: (e.type === 'spend' ? creators.spend : creators.refund).get(
          wire.hex(e.id)
        ),
      }));
    const recent = [
      ...new Set(
        made
          .filter(({c}) => !c || wire.hex(c.author) === this.userHex)
          .toSorted((a, b) => (b.c?.seq ?? Infinity) - (a.c?.seq ?? Infinity))
          .map(x => x.head)
      ),
    ];
    const start = monthStart(today, day);
    this.longTerm(ws, heads, w.month_day === undefined ? null : start);
    const toMove = order.flatMap(h =>
      h.holding && h.holding.toMove > 0
        ? [
            {
              head: h.id,
              name: h.name,
              currency: h.currency,
              minor: h.minor,
              ...h.holding,
            },
          ]
        : []
    );
    return {
      groups,
      heads,
      sums,
      recent,
      waiting,
      monthDay: w.month_day === undefined ? null : day,
      toMove,
      days: w.month_day === undefined ? null : this.dayView(ws, today),
      notMatching: order.flatMap(h =>
        h.holding && h.holding.gap !== 0
          ? [
              {
                head: h.id,
                name: h.name,
                currency: h.currency,
                minor: h.minor,
                ...h.holding,
              },
            ]
          : []
      ),
      income: this.income(
        ws,
        heads.map((h): IncomeHead => ({
          currency: h.currency,
          kind: h.kind,
          amount: readers.optNum(h.amount, 'amount'),
          target: readers.optNum(h.target, 'target'),
          amount_main: readers.optNum(h.amount_main, 'amount_main'),
          months: h.months,
        })),
        day,
        today,
        household?.forIncome
      ), // The share of your Home head counts as given (8a).
      home: household ? {month: household.month, ask: household.ask} : null,
      month: w.month_day
        ? {
            start,
            name: monthName(start, day),
            next: monthName(nextStart(start, day), day),
            nextStart: nextStart(start, day),
            ...dayOf(today, day),
          }
        : null,
      // The budget models from this month forward, for "From January: Salary
      // hike" (10a). Also the drafts that are not live yet (11b).
      planned: models
        .filter(m => m.from >= start)
        .map(m => ({
          from: m.from,
          name: monthName(m.from, day),
          reason: m.reason,
          changes: m.changed.length,
        })),
      drafts: ws
        .entities('draft')
        .filter(d => !d.fields.live)
        .map(d => ({
          id: wire.hex(d.id),
          month: readers.str(d.fields.month, 'month'),
          reason: readers.str(d.fields.reason, 'reason'),
        })),
      ratio: wire.fieldsList(w.ratio ?? []).map(r => ({
        from: readers.str(r.from, 'from'),
        shares: sharesOut(wire.fieldsList(r.shares)),
      })),
    };
  }

  /**
   * Find where the money of each long-term head is (build.md, Long-term money,
   * version 10).
   *
   * For each head, the function finds these items:
   * - Its accounts, and what each account holds.
   * - Its gap.
   * - The amount to move this month.
   * - The accounts that "Record transfer" fills in (19a, 6a, 7b).
   * It sets these items on each head as `holding`.
   *
   * @param ws - The workspace.
   * @param heads - The heads. The function changes them.
   * @param start - The start of this month, or null if the month's day is not
   *   set.
   * @throws Malformed if a field has an incorrect type.
   */
  private longTerm(
    ws: Workspace,
    heads: Array<{
      id: string;
      kind: string;
      stopped: boolean;
      balance: number;
      month: Month | null;
      holding?: Holding;
    }>,
    start: string | null
  ): void {
    /**
     * Get the fields of an account.
     *
     * @param id - The account ID.
     * @returns The fields, or undefined if the account is not there.
     */
    const account = (id: Bytes) => ws.entity('account', id)?.fields;
    /**
     * Get the fields of a head.
     *
     * @param id - The head ID.
     * @returns The fields, or undefined if the head is not there.
     */
    const head = (id: Bytes) => ws.entity('head', id)?.fields;
    const totals = ws.holdings();
    const last = new Map<
      string,
      {date: string; from: string; to: string | null}
    >();
    const moved = new Map<string, number>();
    for (const {fields: t} of ws.entities('transfer')) {
      if (t.head === undefined) continue;
      const h = wire.hex(readers.bytes(t.head));
      const effs = heldEffects('transfer', t, account, head);
      const to = effs.find(
        ([a, , n]) => n > 0 && wire.equal(a, readers.bytes(t.to))
      );
      if (readers.str(t.date) >= (last.get(h)?.date ?? ''))
        last.set(h, {
          date: readers.str(t.date),
          from: wire.hex(readers.bytes(t.from)),
          to: to ? wire.hex(to[0]) : null,
        });
    }
    for (const x of totals.applied ?? [])
      if (start && x.type === 'transfer' && x.date >= start)
        moved.set(x.head, (moved.get(x.head) ?? 0) + x.n);
    for (const h of heads) {
      if (!LONG_KINDS.includes(h.kind) || h.stopped) continue;
      const rows = [...totals]
        .filter(([k, n]) => n !== 0 && k.endsWith(h.id))
        .map(([k, n]) => ({account: k.slice(0, 32), n}));
      /**
       * Get the name of an account.
       *
       * @param id - The account ID, as hex.
       * @returns The name.
       * @throws Malformed if a field has an incorrect type.
       */
      const named = (id: string) =>
        readers.str(account(wire.fromHex(id))?.name);
      const x = headHeld(
        h.balance,
        start ? h.month : null,
        rows,
        moved.get(h.id) ?? 0
      );
      const to = into(rows, last.get(h.id)?.to ?? null);
      h.holding = {
        ...x,
        into: to,
        intoName: to ? named(to) : null,
        from: last.get(h.id)?.from ?? null,
        rows: rows.map(r => ({
          ...r,
          name: named(r.account),
          closed: account(wire.fromHex(r.account))?.closed === true,
        })),
        starts: ws
          .entities('held')
          .filter(e => wire.hex(readers.bytes(e.fields.head)) === h.id)
          .map(e => ({
            id: wire.hex(e.id),
            account: wire.hex(readers.bytes(e.fields.account)),
            name: named(wire.hex(readers.bytes(e.fields.account))),
            amount: readers.num(e.fields.amount, 'amount'),
          })),
        accounts: ws
          .entities('account')
          .filter(
            a =>
              a.fields.closed !== true &&
              canHold(a.fields, head(wire.fromHex(h.id)))
          )
          .map(a => ({
            id: wire.hex(a.id),
            name: readers.str(a.fields.name, 'name'),
          })),
      };
    }
  }

  /**
   * Do the income check of your books (build.md, Income), after the expected
   * income is set.
   *
   * The check gives the numbers of this month. It also gives each month that
   * ended with a leftover above zero and no account for it yet, the oldest
   * first. The leftover is what came in minus what the budget heads got.
   *
   * For a household (answer 7c), the expected income is what the app expects
   * the members to hand over. What came in counts what they handed over, and
   * also the income of the household.
   *
   * @param ws - The workspace.
   * @param heads - The budget heads.
   * @param day - The month's day.
   * @param today - The day to use as today.
   * @param home - The income of the household, for a household.
   * @returns The check, or null if the expected income or the main currency is
   *   not set, or if there are no months.
   * @throws Malformed if a field has an incorrect type.
   */
  private income(
    ws: Workspace,
    heads: IncomeHead[],
    day: Day,
    today: string,
    home?: HomeIncome
  ) {
    const w = this.wsFields(ws);
    const expected =
      home?.expected ??
      wire.fieldsList(w.expected ?? [], 'expected').map(x => ({
        from: readers.str(x.from, 'from'),
        amount: readers.num(x.amount, 'amount'),
      }));
    const main = readers.optStr(w.currency);
    if (!expected.length || !main) return null;
    /**
     * Get an amount in the main currency.
     *
     * @param currency - The currency of the amount.
     * @param x - The fields that have the `amount` and the `amount_main`.
     * @returns The amount in the main currency.
     * @throws Malformed if a field has an incorrect type.
     */
    const asMain = (currency: unknown, x: wire.Fields) =>
      inMain(currency, main, readers.num(x.amount), x.amount_main);
    const moves = ws
      .entities('move')
      .filter(({fields: m}) => !m.from !== !m.to)
      .map(({fields: m}) => ({
        date: readers.str(m.date),
        n:
          (m.to ? 1 : -1) *
          asMain(
            ws.entity('head', readers.bytes(m.to ?? m.from))?.fields.currency,
            m
          ),
      }));
    const came = ws
      .liveEntries()
      .filter(e => e.type === 'income')
      .map(e => ({
        date: readers.str(e.fields.date),
        n: asMain(
          ws.entity('account', readers.bytes(e.fields.account))?.fields
            .currency,
          e.fields
        ),
      }))
      .concat(
        ws
          .entities('emi')
          .filter(e => !emiPaid(e.fields))
          .map(e => ({
            date: readers.str(e.fields.date),
            n: this.emiIncome(ws, e.fields, main),
          }))
      )
      .concat(home?.came ?? []);
    const months = incomeMonths(expected, main, heads, moves, came, day, today);
    const answered = new Set(
      ws.entities('leftover').map(l => readers.str(l.fields.month))
    );
    const now = monthStart(today, day);
    const waiting = months
      .filter(
        m => m.start < now && m.cameIn > m.given && !answered.has(m.start)
      )
      .map(m => ({start: m.start, name: m.name, amount: m.cameIn - m.given}));
    return months.length
      ? {currency: main, from: expected[0].from, month: months.at(-1)!, waiting}
      : null; // No months: the expected income starts after this clock's month.
  }

  /**
   * Get the view of your Home head (build.md, Your Home head).
   *
   * The view has the household of the Home head, and your part when each head
   * of the household follows its ratio. It also has the share of this month
   * for each head, and if you left the household.
   *
   * @param ws - The workspace.
   * @param h - The Home head: its ID and its household.
   * @param today - The day to use as today.
   * @returns The view of the Home head.
   * @throws Malformed if a field has an incorrect type.
   */
  private async homeHeadView(
    ws: Workspace,
    h: {id: string; household: string},
    today: string
  ): Promise<HomeView> {
    const share = ws
      .entities('share')
      .filter(
        x =>
          wire.hex(readers.bytes(x.fields.head)) === h.id &&
          readers.str(x.fields.month) <= today
      )
      .toSorted((a, b) =>
        readers.str(a.fields.month).localeCompare(readers.str(b.fields.month))
      )
      .at(-1)?.fields;
    // `left` tells when you left or when you were removed. Only you get this
    // from the server (answer 24). It is null while you are a member.
    const gone = (this.lastMe?.left ?? []).find(
      x => wire.hex(f.uuidBytes(x.id)) === h.household
    );
    const out: HomeView = {
      share: share
        ? {
            month: readers.str(share.month, 'month'),
            amount: readers.num(share.amount, 'amount'),
            heads: wire.fieldsList(share.heads, 'heads').map(x => ({
              name: readers.str(x.name, 'name'),
              amount: readers.num(x.amount, 'amount'),
            })),
          }
        : null,
      part: null,
      left: gone ? {at: gone.at, removed: gone.removed} : null,
    };
    if (gone || this.workspaceStatus(h.household) !== 'ok') return out;
    const home = await this.open(h.household);
    const w = this.wsFields(home);
    const own = home
      .entities('head')
      .some(x => Array.isArray(x.fields.shares) && x.fields.shares.length);
    const ratio = wire.fieldsList(w.ratio ?? []);
    const end = nextStart(monthStart(today, monthDays(w)), monthDays(w));
    const now = ratio.findLast(r => readers.str(r.from) < end) ?? ratio[0];
    // If there is no ratio, the first member has all of it. The first member
    // is not always you. This is how `partsFor()` writes the shares (review
    // C.2.11).
    if (!own)
      out.part = now
        ? (readers.optNum(
            wire
              .fieldsList(now.shares)
              .find(x => wire.hex(readers.bytes(x.member)) === this.userHex)
              ?.part
          ) ?? 0)
        : firstMember(home) === this.userHex
          ? SHARES
          : 0;
    return out;
  }

  /**
   * Get the interest of a received EMI, in the main currency (7a).
   *
   * @param ws - The workspace.
   * @param e - The fields of the EMI.
   * @param main - The main currency.
   * @returns The interest, in the main currency.
   * @throws Malformed if a field has an incorrect type.
   */
  private emiIncome(ws: Workspace, e: wire.Fields, main: string): number {
    return inMain(
      this.accountCurrency(ws, readers.bytes(e.account)),
      main,
      emiInterest(e),
      e.amount_main
    );
  }

  /**
   * Find what the members handed over to a household (build.md, Home's income
   * check).
   *
   * The sums are in the main currency of the household. A sum that a member
   * gave is positive. These items count:
   * - The transfers from an account that a member lets the household use.
   * - The spends and refunds of the household paid from such an account.
   * - The income of the household that is marked as the income of a member.
   * `kind` tells what each item was.
   *
   * @param ws - The workspace of the household.
   * @param main - The main currency, or null if there is none.
   * @returns For each item: its date, the member, the sum and the kind.
   * @throws Malformed if a field has an incorrect type.
   */
  private handedOver(
    ws: Workspace,
    main: string | null
  ): Array<{date: string; member: string; n: number; kind: string}> {
    const ctx = ws.context();
    // The currency of each account. The app finds each one only once.
    const currencies = new Map<string, string | null>();
    /**
     * Get the currency of an account, and keep it for the next time.
     *
     * @param a - The account ID.
     * @returns The currency, or null.
     */
    const currencyOf = (a: Bytes) => {
      const k = wire.hex(a);
      if (!currencies.has(k)) currencies.set(k, this.accountCurrency(ws, a));
      return currencies.get(k)!;
    };
    const heads = new Map(
      ws.entities('head').map(h => [wire.hex(h.id), h.fields])
    );
    const out: Array<{date: string; member: string; n: number; kind: string}> =
      [];
    for (const e of ws.liveEntries()) {
      const date = readers.str(e.fields.date);
      if (e.type === 'transfer') {
        const [[a, na], [b, nb]] = effects('transfer', e.fields);
        for (const [mine, theirs, nTheirs] of [
          [a, b, nb],
          [b, a, na],
        ] as Array<[Bytes, Bytes, number]>) {
          const m = ctx.member(mine);
          if (!m || ctx.member(theirs)) continue;
          const [from, to] = [
            currencyOf(readers.bytes(e.fields.from)),
            currencyOf(readers.bytes(e.fields.to)),
          ];
          const n =
            Math.sign(nTheirs) *
            entryInMain('transfer', e.fields, from, main, to); // review A.10
          if (n)
            out.push({date, member: wire.hex(m.owner), n, kind: 'transfer'});
        }
      } else if (e.type === 'spend' || e.type === 'refund') {
        const m = ctx.member(readers.bytes(e.fields.account));
        if (!m) continue;
        const head = e.fields.head
          ? (heads.get(wire.hex(readers.bytes(e.fields.head))) ??
            ws.entity('head', readers.bytes(e.fields.head))?.fields)
          : undefined; // This also finds a deleted head.
        const n = entryInMain(
          e.type,
          e.fields,
          currencyOf(readers.bytes(e.fields.account)),
          main,
          readers.optStr(head?.currency)
        ); // review A.10
        if (n)
          out.push({
            date,
            member: wire.hex(m.owner),
            n: e.type === 'spend' ? n : -n,
            kind: e.type,
          });
      } else if (e.type === 'income' && e.fields.whose) {
        const n = inMain(
          currencyOf(readers.bytes(e.fields.account)),
          main,
          readers.num(e.fields.amount),
          e.fields.amount_main
        );
        if (n)
          out.push({
            date,
            member: wire.hex(readers.bytes(e.fields.whose)),
            n,
            kind: 'income',
          });
      } else if (e.type === 'emi' && e.fields.whose && main) {
        // A received EMI: its interest counts as income.
        const n = this.emiIncome(ws, e.fields, main);
        if (n)
          out.push({
            date,
            member: wire.hex(readers.bytes(e.fields.whose)),
            n,
            kind: 'income',
          });
      }
    }
    return out;
  }

  /**
   * Do the check of a household (answers 7b, 7c, 7d and 12).
   *
   * The check has these items:
   * - The share of each member this month, what each member handed over,
   *   what is carried, and what remains to hand over.
   * - The numbers that the income check of the household uses.
   * - The question about the ratio, when the members changed.
   *
   * @param ws - The workspace of the household.
   * @param today - The day to use as today.
   * @returns The month, the question about the ratio, and the numbers for the
   *   income check.
   */
  private homeCheck(ws: Workspace, today: string) {
    const {shares, day, main, members} = this.homeShares(ws, today);
    const handed = this.handedOver(ws, main);
    const h = handing(shares, handed, members, day, today);
    /**
     * Find the name of a member.
     *
     * @param u - The user ID, as hex.
     * @returns The name, or null if the member has no name.
     * @throws Malformed if a field has an incorrect type.
     */
    const name = (u: string) =>
      readers.optStr(ws.entity('profile', wire.fromHex(u))?.fields.name) ??
      null;
    const expected = new Map<string, number>();
    for (const m of shares)
      for (const s of m.byMember.values())
        expected.set(m.start, (expected.get(m.start) ?? 0) + s.main);
    return {
      month: {
        start: h.start,
        name: h.name,
        members: h.byMember.map(x => ({
          ...x,
          name: name(x.member),
          left: !members.includes(x.member),
          me: x.member === this.userHex,
        })),
      },
      ask: this.ratioAsk(ws, today, members),
      forIncome: {
        expected: [...expected]
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([from, amount]) => ({from, amount})),
        came: handed
          .filter(x => x.kind !== 'income')
          .map(x => ({date: x.date, n: x.n})), // The income counts already.
      } satisfies HomeIncome,
    };
  }

  /**
   * Make the question about the ratio for the next month (answers 6a, 6b, 6c,
   * 11).
   *
   * The app asks the earners when a member joined or left after the ratio
   * that applies now. The question is about the ratio of Home. It is also
   * about each budget head with its own shares, if these shares do not cover
   * all the members now.
   *
   * @param ws - The workspace of the household.
   * @param today - The day to use as today.
   * @param members - The user IDs of the members now, as hex.
   * @returns The question, or null if there is no question.
   */
  private ratioAsk(ws: Workspace, today: string, members: string[]) {
    const models = this.modelsIn(ws);
    const w = this.wsFields(ws, models);
    const heads = this.modelHeads(ws, models).filter(
      x => x.fields.kind !== HOME_KIND
    );
    if (!heads.length) return null;
    const day = monthDays(w);
    /**
     * Tell if a list has the same members as the members now.
     *
     * @param list - The user IDs, as hex.
     * @returns `true` if the list has the same members.
     */
    const same = (list: string[]) =>
      list.length === members.length && list.every(m => members.includes(m));
    const ratio = wire.fieldsList(w.ratio ?? []);
    const now = ratio.length
      ? sharesOut(wire.fieldsList(ratio.at(-1)!.shares))
      : [{member: firstMember(ws), part: SHARES}];
    const inRatio = now.map(x => readers.str(x.member));
    const own = heads
      .filter(x => Array.isArray(x.fields.shares) && x.fields.shares.length)
      .map(({id, fields: x}) => {
        const latest =
          wire.fieldsList(x.reshared ?? []).at(-1)?.shares ?? x.shares;
        return {
          id: wire.hex(id),
          name: readers.str(x.name, 'name'),
          shares: sharesOut(wire.fieldsList(latest)),
        };
      })
      .filter(x => !same(x.shares.map(y => y.member)));
    // The app does not ask again if a draft that is not live yet has the
    // answer (18b).
    const pending = ws.entities('draft').filter(d => !d.fields.live);
    /**
     * Tell if shares cover the same members as the members now.
     *
     * @param shares - The shares, or undefined if there are none.
     * @returns `true` if the shares cover the same members.
     */
    const covers = (shares: wire.Value | undefined) =>
      Array.isArray(shares) &&
      shares.length > 0 &&
      same(sharesOut(wire.fieldsList(shares)).map(y => y.member));
    const ratioDone =
      same(inRatio) || pending.some(d => covers(d.fields.ratio));
    const left = own.filter(
      x =>
        !pending.some(d =>
          covers(
            ws.entity('draft_head', f.draftHeadId(d.id, wire.fromHex(x.id)))
              ?.fields.shares
          )
        )
    );
    if (ratioDone && !left.length) return null;
    return {
      from: nextStart(monthStart(today, day), day),
      until: now,
      heads: left,
      joined: ratioDone ? [] : members.filter(m => !inRatio.includes(m)),
      left: ratioDone ? [] : inRatio.filter(m => !members.includes(m)),
    };
  }

  /**
   * Get what each live spend, refund and move adds to its heads, on its date,
   * by head.
   *
   * The app keeps the result until something changes, because the budget of a
   * household used it three times (review C.4.14). Callers read the result,
   * and they never change it.
   *
   * @param ws - The workspace.
   * @returns The flows of each head, by head ID.
   */
  private headFlows(ws: Workspace): Map<string, Flow[]> {
    const kept = this.flowsKept.get(ws);
    if (kept?.v === ws.version) return kept.flows;
    const flows = this.workFlows(ws);
    this.flowsKept.set(ws, {v: ws.version, flows});
    return flows;
  }

  /**
   * Calculate the flows of each head. The `headFlows` method keeps the result.
   *
   * @param ws - The workspace.
   * @returns The flows of each head, by head ID.
   * @throws Malformed if a field has an incorrect type.
   */
  private workFlows(ws: Workspace): Map<string, Flow[]> {
    const flows = new Map<string, Flow[]>();
    for (const e of [
      ...ws.liveEntries(),
      ...ws.entities('move').map(m => ({type: 'move', ...m})),
    ]) {
      for (const [h, n] of headEffects(e.type, e.fields)) {
        const k = wire.hex(h);
        if (!flows.has(k)) flows.set(k, []);
        flows.get(k)!.push({date: readers.str(e.fields.date), type: e.type, n});
      }
    }
    for (const {fields: x} of ws.entities('share')) {
      // The money of a Home head for a month (version 9).
      const k = wire.hex(readers.bytes(x.head));
      if (!flows.has(k)) flows.set(k, []);
      flows.get(k)!.push({
        date: readers.str(x.month),
        type: 'share',
        n: readers.num(x.amount),
        ...(x.amount_main === undefined
          ? {}
          : {main: readers.num(x.amount_main)}),
      });
    }
    return flows;
  }

  /**
   * Get the entries of an account, the newest first by the date of the entry,
   * with what each entry added to the account.
   *
   * @param hex - The workspace ID, as hex.
   * @param accountId - The account ID, as hex.
   * @returns The rows, with the names of who added and who changed each
   *   entry.
   */
  async accountEntries(
    hex: string,
    accountId: string
  ): Promise<AccountEntry[]> {
    const ws = await this.open(hex);
    const account = wire.fromHex(accountId);
    const rows = ws
      .liveEntries()
      .flatMap(e =>
        effects(e.type, e.fields)
          .filter(([a]) => wire.equal(a, account))
          .map(([, n]) => merged(this.entryJson(ws, e.type, e.id), {moved: n}))
      )
      .toSorted(byDateDesc)
      .map(r => {
        // Find the last change of the entry. Thus an entry that changed after
        // the account balanced can tell who changed it, and when.
        // The last change of a live entry is an update, because a delete ends
        // the entry.
        const c = ws.lastChangeAfter(r.type, wire.fromHex(r.id), 0);
        const changed: {
          changedSeq?: number;
          changedBy?: string;
          changedAt?: number;
        } = c
          ? {changedSeq: c.seq, changedBy: wire.hex(c.author), changedAt: c.at}
          : {};
        return merged(r, changed);
      });
    const names = await this.nameMap(
      hex,
      ws,
      new Set(
        rows.flatMap(r => [r.by, r.changedBy]).filter((x): x is string => !!x)
      )
    );
    return rows.map(r =>
      merged(r, {
        byName: (r.by && names[r.by]?.name) ?? null,
        byIsUsername: !!(r.by && names[r.by]?.username),
        changedByName: (r.changedBy && names[r.changedBy]?.name) ?? null,
        changedByIsUsername: !!(r.changedBy && names[r.changedBy]?.username),
      })
    );
  }

  /**
   * Get the spends, refunds and moves of a budget head, with what each one
   * added to the head. The newest are first, by the date of the entry.
   *
   * The entries with a date after a head stopped count in the first head that
   * took its place. These entries tell the head that they were in (3a, PR 2).
   *
   * @param hex - The workspace ID, as hex.
   * @param headId - The head ID, as hex.
   * @param today - The day to use as today.
   * @returns The rows, with the names of who added each entry.
   */
  headEntries(
    hex: string,
    headId: string,
    today = localDay()
  ): ReturnType<Engine['headRows']> {
    return this.headRows(hex, headId, today);
  }

  /**
   * Make the rows of a budget head (see `headEntries`).
   *
   * @param hex - The workspace ID, as hex.
   * @param headId - The head ID, as hex.
   * @param today - The day to use as today.
   * @param keep - Tells which entries to make rows of, from their fields
   *   first. Thus the rows of a month do not cost as much as the rows of the
   *   full head (review C.4.4).
   * @returns The rows, with the names of who added each entry.
   */
  private async headRows(
    hex: string,
    headId: string,
    today: string,
    keep: (type: string, x: wire.Fields) => boolean = () => true
  ) {
    const ws = await this.open(hex);
    const countsIn = this.countsIn(
      ws,
      await this.budget(hex, today),
      monthDays(ws.record())
    );
    const rows = [
      ...ws.liveEntries(),
      ...ws.entities('move').map(m => ({type: 'move', ...m})),
    ]
      .filter(e => keep(e.type, e.fields))
      .flatMap(e =>
        headEffects(e.type, e.fields)
          .filter(
            ([h]) =>
              countsIn(wire.hex(h), readers.str(e.fields.date)).head === headId
          )
          .map(([h, n]) => {
            const was: {wasHead?: string | null} =
              wire.hex(h) !== headId
                ? {
                    wasHead:
                      readers.optStr(ws.entity('head', h)?.fields.name) ?? null,
                  }
                : {};
            return merged(
              merged(this.entryJson(ws, e.type, e.id), {moved: n}),
              was
            );
          })
      )
      .toSorted(byDateDesc);
    const names = await this.nameMap(
      hex,
      ws,
      new Set(rows.flatMap(r => (r.by ? [r.by] : [])))
    );
    return rows.map(r =>
      merged(r, {
        byName: (r.by && names[r.by]?.name) ?? null,
        byIsUsername: !!(r.by && names[r.by]?.username),
      })
    );
  }

  /**
   * Make an entry as the screens read it: IDs as hex, with who added it and
   * when.
   *
   * A deleted entry keeps its last fields.
   *
   * @param ws - The workspace.
   * @param type - The type of the entry.
   * @param id - The entry ID.
   * @returns The entry for the screens.
   */
  protected entryJson(ws: Workspace, type: string, id: Bytes): EntryOut {
    const e = ws.entity(type, id);
    const made = ws.creator(type, id);
    /**
     * Find the name of the account in a field of the entry.
     *
     * @param k - The name of the field.
     * @returns The name of the account, or undefined if the entry does not
     *   have the field.
     * @throws Malformed if a field has an incorrect type.
     */
    const name = (k: string) =>
      e?.fields[k]
        ? this.accountName(ws, readers.bytes(e.fields[k]))
        : undefined;
    /**
     * Find the name of the head in a field of the entry.
     *
     * @param k - The name of the field.
     * @returns The name of the head, null if the head has no name, or
     *   undefined if the entry does not have the field.
     * @throws Malformed if a field has an incorrect type.
     */
    const head = (k: string) =>
      e?.fields[k]
        ? (readers.optStr(
            ws.entity('head', readers.bytes(e.fields[k]))?.fields.name
          ) ?? null)
        : undefined;
    const fields = e?.fields ?? {};
    return merged(merged({type, id: wire.hex(id)}, idsOut(fields)), {
      ...entryCommon(fields),
      deleted: !!e?.deleted,
      by: made ? wire.hex(made.author) : null,
      at: made?.at ?? null,
      seq: made?.seq ?? 0,
      fromName: type === 'move' ? head('from') : name('from'),
      toName: type === 'move' ? head('to') : name('to'),
      accountName: name('account'),
      headName: head('head'),
      loanName: name('loan'),
      unsent: !!e?.pending,
    });
  }

  /**
   * Make the Log (build.md, Step 2): each accepted change, the newest first.
   *
   * The Log also has a row when a member joins, leaves or gets a new role.
   * The row of a change has the record as the change left it. It also has the
   * values that the fields of the change had before.
   * The screens give the words for the rows, and filter and search them.
   * ponytail: the app makes all the rows at one time. If logs become larger
   * than a few thousand rows, add pages here.
   *
   * @param hex - The workspace ID, as hex.
   * @param today - The day to use as today.
   * @returns The rows, the names, the roles, the last row seen, and the last
   *   applied seq.
   * @throws Malformed if a column or a field has an incorrect type.
   */
  async log(hex: string, today = localDay()): Promise<LogView> {
    const ws = await this.open(hex);
    // The Log loads again at each event. It is built again only if the copy
    // changed (review C.4.8).
    const key = `${ws.version}|${ws.appliedSeq}|${today}|${this.userHex}`;
    const kept = this.logKept.get(ws);
    if (kept?.key === key) return kept.view;
    const view = await this.buildLog(hex, ws, today);
    this.logKept.set(ws, {key, view});
    return view;
  }

  /**
   * Build the Log of a workspace (see `log`).
   *
   * @param hex - The id of the workspace, as hex.
   * @param ws - The workspace.
   * @param today - The date of today.
   * @returns The rows of the Log.
   * @throws Malformed if a field has an incorrect type.
   */
  private async buildLog(
    hex: string,
    ws: Workspace,
    today: string
  ): Promise<LogView> {
    const day = monthDays(ws.record());
    // Record key -> the fields of the record up to now.
    const now = new Map<string, wire.Fields>();
    // Record key -> who added the record, and when.
    const made = new Map<string, {by: string; at: number}>();
    const gone = new Set<string>();
    const rows: LogRow[] = [];
    // The one reader of accepted changes (review C.2.6).
    const sentRows = ws.history().map(r => ({...r, unsent: false}));
    // The changes that this device did not send yet come next, as if sent.
    // They show "Not sent yet" in place of who made them (build.md, Offline).
    // Get the author once, not for each row (review C.4.10).
    const author = this.me().userId;
    const unsentRows = ws.unsent().map((p, i) => ({
      seq: ws.appliedSeq + i + 1,
      author,
      entity_type: p.entity_type,
      entity_id: p.entity_id,
      action: p.action,
      payload: p.payload,
      client_time: p.client_time,
      unsent: true,
    }));
    // Head -> entry key -> what the entry adds to the head. This is for the
    // "went over" rows (build.md, Months).
    const flows = new Map<string, Map<string, Flow[]>>();
    // The months of each head below zero after the last change that had an
    // effect on the head. The next change uses this as its "before"
    // (review C.4.1).
    const lastUnder = new Map<string, Map<string, number>>();
    // The models up to now, as each month read them at that time.
    const madeLive: Array<{id: string; fields: wire.Fields}> = [];
    let models: Model[] = [];
    // The flows of each head, added by month and kind. The app updates them
    // after each entry. `headMonths` adds them in the same way. Thus a change
    // costs one pass over the months, not over all the entries (review C.4.2).
    const ledger = new Map<string, Map<string, Flow>>();
    const monthOf = new Map<string, string>();
    /**
     * Add flows to the `ledger` of a head, or remove them.
     *
     * @param h - The head ID, as hex.
     * @param list - The flows.
     * @param sign - 1 to add the flows, -1 to remove them.
     */
    const post = (h: string, list: Flow[], sign: 1 | -1) => {
      let l = ledger.get(h);
      if (!l) ledger.set(h, (l = new Map()));
      for (const flow of list) {
        let m = monthOf.get(flow.date);
        if (m === undefined)
          monthOf.set(flow.date, (m = monthStart(flow.date, day)));
        // The sign of a move tells if it goes in or out.
        const k = `${m}|${flow.type}|${flow.type === 'move' && flow.n < 0 ? '-' : '+'}`;
        const x = l.get(k);
        if (x) x.n += sign * flow.n;
        else l.set(k, {date: m, type: flow.type, n: sign * flow.n});
      }
    };
    /**
     * Find the months in which a head ends below zero.
     *
     * The money of each month counts, and the months after this month are
     * included.
     *
     * @param h - The head ID, as hex.
     * @returns The amount below zero, by the start of the month.
     */
    const under = (h: string) => {
      const def = now.get(`head:${h}`);
      if (!def?.from) return new Map<string, number>();
      const ms = headMonths(
        readHeadDef(headWithModels(def, h, models)),
        [...(ledger.get(h)?.values() ?? [])],
        day,
        today,
        true
      );
      return new Map(ms.filter(m => m.left < 0).map(m => [m.start, -m.left]));
    };
    for (const c of [...sentRows, ...unsentRows]) {
      const type = c.entity_type;
      const key = `${type}:${wire.hex(c.entity_id)}`;
      // An unsent create for a record that exists has no effect. The sent
      // ones are not in the history (review C.1.10).
      if (c.action === 'create' && now.has(key)) continue;
      const sent = c.payload ? wire.decode(c.payload) : {};
      const before = now.get(key) ?? {};
      if (type === 'profile') {
        // Display names change in Members. A shared account gets a row when a
        // member shares it, stops it or changes its name.
        now.set(key, {...before, ...sent});
        for (const x of wire.fieldsList(sent.accounts ?? [])) {
          const b = wire
            .fieldsList(before.accounts ?? [])
            .find(y => wire.equal(readers.bytes(y.id), readers.bytes(x.id)));
          const action =
            !b || (b.stopped && !x.stopped)
              ? 'share'
              : !b.stopped && x.stopped
                ? 'stop'
                : b.name !== x.name
                  ? 'rename'
                  : null;
          if (action)
            rows.push({
              seq: c.seq,
              at: c.client_time,
              by: wire.hex(c.author),
              type: 'shared',
              id: wire.hex(readers.bytes(x.id)),
              action,
              fields: idsOut({name: x.name}),
              was: b ? idsOut({name: b.name}) : {},
              changed: [],
            });
        }
        continue;
      }
      const was =
        c.action === 'update'
          ? Object.fromEntries(
              Object.keys(sent)
                .filter(k => k in before)
                .map(k => [k, before[k]])
            )
          : {};
      const after = {...before, ...sent};
      now.set(key, after);
      if (c.action === 'create' && !made.has(key))
        made.set(key, {by: wire.hex(c.author), at: c.client_time});
      if (
        type === 'draft' ||
        type === 'draft_head' ||
        type === 'scenario' ||
        type === 'view'
      )
        continue; // Earner plans (4a, 15a) and saved views are not for the Log.
      if (type === 'model') {
        madeLive.push({id: wire.hex(c.entity_id), fields: after});
        models = modelsOf(madeLive);
        for (const h of Object.keys(wire.fields(after.heads)))
          lastUnder.delete(h);
      }
      const shown =
        type === 'leftover'
          ? {...after, name: monthName(readers.str(after.month), day)}
          : type === 'model'
            ? {
                ...after,
                name: monthName(readers.str(after.from), day),
                changes: wire.list(after.changed).length,
                heads: {},
              }
            : after;
      // One row for an import, not one row for each entry (2a).
      const folded = c.action === 'create' && after.import !== undefined;
      if (!folded)
        rows.push({
          seq: c.seq,
          at: c.client_time,
          by: wire.hex(c.author),
          type,
          id: wire.hex(c.entity_id),
          action: c.action,
          fields: idsOut(shown),
          was: idsOut(was),
          changed: Object.keys(sent),
          key,
          unsent: c.unsent,
        });
      // A change can put a month of a budget head below zero, when the month
      // was not below zero before. Then the change gets a row just above it
      // that no member made. The row has the amount of the first such month.
      // This is the month of the change, or a subsequent month that its
      // carry-over gets to.
      // The amount or the kind of the head can be different now.
      if (type === 'head') lastUnder.delete(wire.hex(c.entity_id));
      const touched = new Set(
        [
          ...(c.action === 'create' ? [] : headEffects(type, before)),
          ...(c.action === 'delete' ? [] : headEffects(type, after)),
        ].map(([h]) => wire.hex(h))
      );
      for (const h of touched) {
        const prior = lastUnder.get(h) ?? under(h);
        const mine = flows.get(h) ?? new Map<string, Flow[]>();
        const add =
          c.action === 'delete'
            ? []
            : headEffects(type, after).filter(([x]) => wire.hex(x) === h);
        const list = add.map(([, n]) => ({
          date: readers.str(after.date),
          type,
          n,
        }));
        post(h, mine.get(key) ?? [], -1);
        post(h, list, 1);
        mine.set(key, list);
        flows.set(h, mine);
        const next = under(h);
        lastUnder.set(h, next);
        const first = [...next].find(([m]) => !prior.has(m));
        if (first)
          rows.push({
            seq: c.seq + 0.5,
            at: c.client_time,
            by: null,
            type: 'over',
            id: h,
            action: 'over',
            fields: {head: h, amount: first[1]},
            changed: [],
            unsent: c.unsent,
          });
      }
      if (c.action === 'delete') gone.add(key);
      if (c.action === 'restore') gone.delete(key);
    }
    // A draft that became live tells if a close in it did not occur. The cause
    // is that the head was not at zero on the first day of its month (5, PR 2).
    const all = rows.some(r => r.type === 'model')
      ? this.allMonths(ws, today)
      : null;
    for (const r of rows) {
      if (r.type !== 'model' || !all) continue;
      const heads = wire.fields(now.get(`model:${r.id}`)?.heads ?? {});
      r.open = [...all]
        .filter(([h, x]) => {
          const p = heads[h];
          return (
            x.stop?.open &&
            x.stop.from === r.fields?.from &&
            wire.isFields(p) &&
            p.stop
          );
        })
        .map(([, x]) => ({
          name: readers.str(x.fields.name, 'name'),
          left: x.stop!.left,
          currency: readers.str(x.fields.currency, 'currency'),
          minor: readers.num(x.fields.minor, 'minor'),
        }));
    }
    // The deletes of an undo also go into the row of the import. These are the
    // deletes by the member who did the undo.
    const undoneBy = new Map(
      rows
        .filter(r => r.type === 'import' && r.action === 'update')
        .map(r => [r.id, r.by])
    );
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      const imp = r.fields?.import;
      if (
        r.action === 'delete' &&
        ENTRY_TYPES.includes(r.type) &&
        typeof imp === 'string' &&
        imp &&
        undoneBy.get(imp) === r.by
      )
        rows.splice(i, 1);
    }
    // Debts recorded together are one row (1a): the row of the newest part,
    // with all the parts.
    const batches = new Map<string, LogRow[]>();
    for (const r of rows) {
      const batch = r.fields?.batch;
      if (r.type === 'debt' && r.action === 'create' && batch)
        batches.set(readers.str(batch, 'batch'), [
          ...(batches.get(readers.str(batch)) ?? []),
          r,
        ]);
    }
    for (const parts of batches.values()) {
      const keep = parts.at(-1)!;
      keep.parts = parts.map(r => ({
        id: readers.str(r.id, 'id'),
        paid_for: readers.str(r.fields?.paid_for, 'paid_for'),
        amount: readers.num(r.fields?.amount, 'amount'),
      }));
      keep.total = parts.reduce(
        (n, r) => n + readers.num(r.fields?.amount, 'amount'),
        0
      );
      for (const r of parts.slice(0, -1)) rows.splice(rows.indexOf(r), 1);
    }
    for (const r of rows)
      if (r.type === 'import' && r.key)
        r.accountNames = readers
          .listOf(now.get(r.key)!.accounts, readers.bytes)
          .map(a => this.accountName(ws, a));
    // The rows of an entry open the entry as it is now, with who added it.
    for (const r of rows) {
      if (!ENTRY_TYPES.includes(r.type) || r.key === undefined) continue;
      Object.assign(r, {
        now: idsOut(now.get(r.key)!),
        gone: gone.has(r.key),
        addedBy: made.get(r.key)?.by ?? null,
        addedAt: made.get(r.key)?.at ?? null,
      });
    }
    // "Recurring" (10a): an entry that a rule made tells so. The rows of the
    // rule also show the rule.
    // Make the summary once for each rule, not for each row (review C.4.7).
    const summaries = new Map<string, RuleSummary | null>();
    /**
     * Get the summary of a rule, and keep it for the next row.
     *
     * @param id - The rule ID, as hex.
     * @returns The summary, or null if the rule is not there.
     */
    const summary = (id: string): RuleSummary | null => {
      if (!summaries.has(id)) {
        const rec = ws.entity('rule', wire.fromHex(id));
        summaries.set(
          id,
          rec ? this.ruleSummary(ws, wire.fromHex(id), rec.fields) : null
        );
      }
      return summaries.get(id)!;
    };
    for (const r of rows) {
      const rule = r.fields?.rule;
      const rid =
        r.type === 'rule'
          ? r.id
          : typeof rule === 'string' && ENTRY_TYPES.includes(r.type)
            ? rule
            : null;
      const s = rid && summary(rid);
      if (s) r.repeat = s;
    }
    for (const r of ws.db.selectObjects(
      'select seq, body from control order by seq'
    )) {
      const b = wire.decode(readers.bytes(r.body));
      if (!['join', 'role', 'leave', 'remove'].includes(readers.str(b.type)))
        continue;
      const member = b.type === 'leave' ? b.signer : b.member;
      const role =
        b.type === 'join'
          ? (ws.state.invites.get(wire.hex(readers.bytes(b.invite_id)))?.role ??
            null)
          : b.type === 'role'
            ? readers.str(b.role)
            : null;
      rows.push({
        seq: readers.num(r.seq, 'seq'),
        at: readers.num(b.time, 'time'),
        by: wire.hex(readers.bytes(b.signer)),
        type: 'member',
        action: readers.str(b.type),
        member: wire.hex(readers.bytes(member)),
        role,
      });
    }
    rows.sort((a, b) => b.seq - a.seq);
    const ids = new Set(
      rows.flatMap(r =>
        [
          r.by,
          r.member,
          r.fields?.whose,
          r.fields?.paid_by,
          r.fields?.paid_for,
          r.fields?.paid_to,
          ...(r.parts ?? []).map(x => x.paid_for),
        ].filter((x): x is string => typeof x === 'string' && !!x)
      )
    );
    const names = await this.nameMap(hex, ws, ids);
    const roles: Record<string, string> = {};
    for (const r of rows) if (r.role) roles[r.role] = this.roleName(ws, r.role);
    const seen =
      Number(
        this.db.selectValue('select log_seen from workspaces where id = ?', [
          ws.id,
        ]) ?? 0
      ) || ws.appliedSeq; // Never shown before: nothing is new.
    return {rows, names, roles, seen, applied: ws.appliedSeq};
  }

  /**
   * Find the name of each member.
   *
   * The name is the name that the member signed in the log. If there is none,
   * it is the username that the server has for the member. The function
   * flags a username, because the server can put one username in place of
   * another.
   *
   * @param hex - The workspace ID, as hex.
   * @param ws - The workspace.
   * @param ids - The user IDs, as hex.
   * @returns For each ID: the name or null, and `true` if it is a username.
   */
  protected async nameMap(
    hex: string,
    ws: Workspace,
    ids: Iterable<string>
  ): Promise<Record<string, {name: string | null; username: boolean}>> {
    const names: Record<string, {name: string | null; username: boolean}> = {};
    /**
     * Get the name that a member signed in the log.
     *
     * @param id - The user ID, as hex.
     * @returns The name, or undefined if there is none.
     * @throws Malformed if a field has an incorrect type.
     */
    const own = (id: string) =>
      readers.optStr(ws.entity('profile', wire.fromHex(id))?.fields.name);
    const missing = [...ids].some(id => !own(id));
    const usernames = new Map(
      missing
        ? (await this.members(hex).catch(() => [])).flatMap(m =>
            m.nameIsUsername && m.name ? [[m.userId, m.name] as const] : []
          )
        : []
    );
    for (const id of ids) {
      const shown = own(id);
      names[id] = shown
        ? {name: shown, username: false}
        : {name: usernames.get(id) ?? null, username: usernames.has(id)};
    }
    return names;
  }

  /**
   * Record that the app showed the Log up to a seq.
   *
   * The rows above this seq get the dot the next time.
   *
   * @param hex - The workspace ID, as hex.
   * @param seq - The last seq that the app showed.
   */
  markLogSeen(hex: string, seq: number): void {
    this.db.exec({
      sql: 'update workspaces set log_seen = max(log_seen, ?) where id = ?',
      bind: [seq, wire.fromHex(hex)],
    });
  }

  /**
   * Get the entries in "needs attention".
   *
   * @returns The entries.
   * @throws Malformed if a column has an incorrect type.
   */
  attention(): AttentionItem[] {
    // `fields` tells what the change set. Thus a change to the record of the
    // workspace can tell which setting it was.
    const str = readers.nullable(readers.str);
    return this.db
      .selectObjects(
        'select id, workspace_id, code, entity_type, action, payload, client_time from attention order by id'
      )
      .map(({payload, ...r}) => ({
        id: readers.num(r.id, 'id'),
        workspace_id: wire.hex(readers.bytes(r.workspace_id)),
        code: readers.str(r.code, 'code'),
        entity_type: str(r.entity_type, 'entity_type'),
        action: str(r.action, 'action'),
        client_time: readers.nullable(readers.num)(
          r.client_time,
          'client_time'
        ),
        fields: payload ? Object.keys(wire.decode(readers.bytes(payload))) : [],
      }));
  }

  /**
   * Remove one entry from "needs attention", or all of them.
   *
   * @param id - The ID of the entry, or undefined for all the entries.
   */
  dismissAttention(id?: number): void {
    if (id === undefined) this.db.exec('delete from attention');
    else this.db.exec({sql: 'delete from attention where id = ?', bind: [id]});
  }
}
