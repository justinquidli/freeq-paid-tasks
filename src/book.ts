// Tasks, budget and the decisions the bot makes. No I/O beyond the
// load/save functions it is given, so every rule here is unit-tested.
//
// A task runs like a short contest: it stays open for a set time and takes
// one submission per person (sending again replaces yours). When time is up,
// the judge reads every submission side by side and picks the best one, or
// none if nothing does the task. Being first wins nothing.
//
// Budget rules (the owner's policy, set in config):
// - totalBudget: everything ever paid plus everything currently offered must
//   stay under it. Offering a task reserves its amount.
// - perTask: no single task above it.
// - autoPayLimit: the agent pays its pick on its own only up to this amount.
//   Above it, the pick waits for the owner's `!pay`.
// - paused: no new tasks and no autonomous payouts. The owner's own `!pay`
//   still works.

import { randomUUID } from 'node:crypto';
import type { TaskCondition } from './conditions/types.ts';
import type { Pick } from './judge.ts';
import type { ConnectRecipient } from './payee.ts';

export type TaskStatus = 'open' | 'judging' | 'awaiting_owner' | 'paying' | 'paid' | 'closed';

export interface Entry {
  did: string;
  nick: string;
  proof: string;
  /** Who gets paid if this wins, when it isn't the submitter (set by the task's condition, e.g. a PR's author). */
  payee?: ConnectRecipient;
  /** How the receipt names `payee`, e.g. "@octocat on GitHub". */
  payeeLabel?: string;
}

export interface Submission extends Entry {
  /** Its number within the task, in order of arrival. */
  n: number;
  /** When it was last sent (a replacement updates this). */
  at: string;
  /** Set when the bot refused to pay it (for example, it resolves to the bot's own wallet). */
  excluded?: string;
}

export interface Task {
  id: number;
  text: string;
  /** Smallest token units, as a decimal string (JSON has no bigint). */
  amount: string;
  status: TaskStatus;
  createdAt: string;
  /** Submissions close, and judging starts, at this time. */
  closesAt: string;
  /** People-only task: submitters need at least this Quidli reputation (0–100). */
  minScore?: number;
  /** Who the task pays: see src/conditions. Absent on tasks saved before conditions existed (contests). */
  condition?: TaskCondition;
  submissions: Submission[];
  /** The judge's decision, kept for the record. */
  pick?: Pick;
  /** The submission being paid, or waiting on the owner. */
  submission?: Submission;
  /** Why the task is waiting on the owner. */
  holdReason?: string;
  /** Set before Connect is called, so a restart retries with the same key and never pays twice. */
  idempotencyKey?: string;
  transferHash?: string;
  paidAt?: string;
}

export interface BookState {
  nextId: number;
  paused: boolean;
  /** Smallest token units paid so far. */
  spent: string;
  tasks: Task[];
}

export interface Policy {
  totalBudget: bigint;
  perTask: bigint;
  autoPayLimit: bigint;
  /** Most submissions one task takes. Bounds what one judge call reads. */
  maxSubmissions: number;
}

export type SubmitResult =
  | { kind: 'rejected'; reason: string }
  | { kind: 'accepted'; n: number; replaced: boolean; closesAt: string };

/** What closing a task leads to. */
export type Outcome =
  | { kind: 'no_submissions' }
  | { kind: 'no_winner' }
  | { kind: 'pay'; submission: Submission }
  | { kind: 'await_owner'; reason: string; submission?: Submission };

export const emptyState = (): BookState => ({ nextId: 1, paused: false, spent: '0', tasks: [] });

const LIVE: TaskStatus[] = ['open', 'judging', 'awaiting_owner', 'paying'];

export class TaskBook {
  constructor(
    private state: BookState,
    private readonly policy: Policy,
    private readonly save: (state: BookState) => void,
    private readonly now: () => number = Date.now,
  ) {
    // Tasks saved by older versions have no submission list or deadline.
    for (const t of state.tasks) {
      t.submissions ??= [];
      t.closesAt ??= t.createdAt;
    }
  }

  get paused(): boolean {
    return this.state.paused;
  }

  get spent(): bigint {
    return BigInt(this.state.spent);
  }

  /** Paid plus currently offered. */
  get committed(): bigint {
    return this.spent + this.live().reduce((sum, t) => sum + BigInt(t.amount), 0n);
  }

  get remaining(): bigint {
    return this.policy.totalBudget - this.committed;
  }

  get(id: number): Task | undefined {
    return this.state.tasks.find((t) => t.id === id);
  }

  live(): Task[] {
    return this.state.tasks.filter((t) => LIVE.includes(t.status));
  }

  /** Tasks whose time is up and that still need judging (including any a restart interrupted mid-judging). */
  due(): Task[] {
    const now = this.now();
    return this.state.tasks.filter((t) => t.status === 'judging' || (t.status === 'open' && Date.parse(t.closesAt) <= now));
  }

  /** Tasks a restart must finish paying: their Connect call may or may not have gone through. */
  inFlight(): Task[] {
    return this.state.tasks.filter((t) => t.status === 'paying');
  }

  create(
    text: string,
    amount: bigint,
    opts: { durationS: number; minScore?: number; condition?: TaskCondition },
  ): { ok: true; task: Task } | { ok: false; reason: string } {
    if (this.state.paused) return { ok: false, reason: 'paused by the owner' };
    if (amount <= 0n) return { ok: false, reason: 'amount must be above zero' };
    if (amount > this.policy.perTask) return { ok: false, reason: 'over the per-task limit' };
    if (amount > this.remaining) return { ok: false, reason: 'over the remaining budget' };
    if (!(opts.durationS > 0)) return { ok: false, reason: 'the time limit must be above zero' };
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, reason: 'the task is empty' };
    const now = this.now();
    const t: Task = {
      id: this.state.nextId++,
      text: trimmed.slice(0, 400),
      amount: amount.toString(),
      status: 'open',
      createdAt: new Date(now).toISOString(),
      closesAt: new Date(now + opts.durationS * 1000).toISOString(),
      submissions: [],
      ...(opts.minScore !== undefined ? { minScore: opts.minScore } : {}),
      ...(opts.condition ? { condition: opts.condition } : {}),
    };
    this.state.tasks.push(t);
    this.save(this.state);
    return { ok: true, task: t };
  }

  /** The owner withdraws a task before anything is paid. Its amount returns to the budget. */
  close(id: number): Task | undefined {
    const t = this.get(id);
    if (!t || !['open', 'awaiting_owner'].includes(t.status)) return undefined;
    t.status = 'closed';
    delete t.submission;
    delete t.holdReason;
    this.save(this.state);
    return t;
  }

  setPaused(paused: boolean): void {
    this.state.paused = paused;
    this.save(this.state);
  }

  /** `!submit`: one submission per DID per task; sending again replaces yours until the task closes. */
  submit(
    id: number,
    entry: Entry,
    ctx: { botDid: string; ownerDid: string; payable: boolean; score?: number | null; selfPayout?: boolean },
  ): SubmitResult {
    const t = this.get(id);
    if (!t) return { kind: 'rejected', reason: `there is no task #${id}` };
    if (t.status !== 'open' || Date.parse(t.closesAt) <= this.now()) return { kind: 'rejected', reason: `#${id} is closed to submissions` };
    if (entry.did === ctx.botDid) return { kind: 'rejected', reason: 'the bot cannot take its own task' };
    if (entry.did === ctx.ownerDid) return { kind: 'rejected', reason: 'the owner cannot take their own task' };
    if (!ctx.payable) return { kind: 'rejected', reason: 'only a did:key agent or a Bluesky (did:plc) account can be paid' };
    if (ctx.selfPayout) {
      return { kind: 'rejected', reason: 'your account is linked to the Connect account that funds this bot, so paying you would pay itself' };
    }
    if (!entry.proof.trim()) return { kind: 'rejected', reason: 'add your work after the task number' };
    if (t.minScore !== undefined) {
      const score = ctx.score ?? null;
      if (score === null || score < t.minScore) {
        return {
          kind: 'rejected',
          reason: `#${id} is for people with a Quidli reputation of ${t.minScore}+ (yours: ${score ?? 'none'}); link accounts at connect.quidli.xyz to build one`,
        };
      }
    }

    const at = new Date(this.now()).toISOString();
    const mine = t.submissions.find((s) => s.did === entry.did);
    if (mine) {
      Object.assign(mine, { nick: entry.nick, proof: entry.proof, at });
      if (entry.payee) mine.payee = entry.payee;
      else delete mine.payee;
      if (entry.payeeLabel) mine.payeeLabel = entry.payeeLabel;
      else delete mine.payeeLabel;
      this.save(this.state);
      return { kind: 'accepted', n: mine.n, replaced: true, closesAt: t.closesAt };
    }
    if (t.submissions.length >= this.policy.maxSubmissions) {
      return { kind: 'rejected', reason: `#${id} already has the most submissions it takes (${this.policy.maxSubmissions})` };
    }
    const s: Submission = { ...entry, n: t.submissions.length + 1, at };
    t.submissions.push(s);
    this.save(this.state);
    return { kind: 'accepted', n: s.n, replaced: false, closesAt: t.closesAt };
  }

  /** Time is up: no more submissions. Returns what the judge should read, or closes the task if no one submitted. */
  startJudging(id: number): { kind: 'no_submissions' } | { kind: 'judge'; submissions: Submission[] } {
    const t = this.must(id);
    if (!t.submissions.length) {
      t.status = 'closed';
      this.save(this.state);
      return { kind: 'no_submissions' };
    }
    t.status = 'judging';
    this.save(this.state);
    return { kind: 'judge', submissions: t.submissions };
  }

  /** No judge configured, or the judge failed: the owner chooses from the submissions. */
  toOwner(id: number, reason: string): Outcome {
    return this.hold(this.must(id), reason);
  }

  /** The judge's pick: no winner returns the amount to the budget; a winner is paid, or waits on the owner. */
  afterPick(id: number, pick: Pick): Outcome {
    const t = this.must(id);
    t.pick = pick;
    if (pick.winner === null) {
      t.status = 'closed';
      this.save(this.state);
      return { kind: 'no_winner' };
    }
    const winner = t.submissions.find((s) => s.n === pick.winner);
    if (!winner) return this.hold(t, 'the judge picked a submission that does not exist');
    // The condition can redirect the payout at decision time (a PR's `Pay to:` line, read at merge).
    if (pick.payee) {
      winner.payee = pick.payee;
      if (pick.payeeLabel) winner.payeeLabel = pick.payeeLabel;
    }
    if (this.state.paused) return this.hold(t, 'the bot is paused', winner);
    if (BigInt(t.amount) > this.policy.autoPayLimit) return this.hold(t, 'above the auto-pay limit', winner);
    this.startPaying(t, winner);
    return { kind: 'pay', submission: winner };
  }

  /** The owner's `!pay <id> [n]`: pays the judge's pick, or submission n instead. */
  ownerApproves(id: number, n?: number): { ok: true; task: Task } | { ok: false; reason: string } {
    const t = this.get(id);
    if (!t) return { ok: false, reason: `there is no task #${id}` };
    if (t.status !== 'awaiting_owner') return { ok: false, reason: `#${id} isn't waiting on you` };
    const chosen = n !== undefined ? t.submissions.find((s) => s.n === n) : t.submission;
    if (!chosen) {
      return { ok: false, reason: n !== undefined ? `#${id} has no submission ${n}` : `say which one: !pay ${id} <submission number>` };
    }
    if (chosen.excluded) return { ok: false, reason: `submission ${chosen.n} can't be paid: ${chosen.excluded}` };
    this.startPaying(t, chosen);
    return { ok: true, task: t };
  }

  /** The owner's `!reject <id>`: pays no one, and the amount returns to the budget. */
  ownerRejects(id: number): Task | undefined {
    const t = this.get(id);
    if (!t || t.status !== 'awaiting_owner') return undefined;
    t.status = 'closed';
    delete t.submission;
    delete t.holdReason;
    this.save(this.state);
    return t;
  }

  paid(id: number, transferHash: string): Task {
    const t = this.must(id);
    t.status = 'paid';
    t.transferHash = transferHash;
    t.paidAt = new Date(this.now()).toISOString();
    delete t.holdReason;
    this.state.spent = (this.spent + BigInt(t.amount)).toString();
    this.save(this.state);
    return t;
  }

  /** A payout the bot called off before sending (it would pay its own wallet): that submission is out, and the owner chooses. */
  cancelPayout(id: number, why: string): Task {
    const t = this.must(id);
    const s = t.submission && t.submissions.find((x) => x.n === t.submission!.n);
    if (s) s.excluded = why;
    delete t.idempotencyKey;
    delete t.submission;
    this.hold(t, why);
    return t;
  }

  /**
   * A payout that did not complete: back to the owner.
   * Keeps idempotencyKey by default so a retry with `!pay` reuses the same key
   * and Connect guarantees the winner is never paid twice. Only clear the key
   * when the server explicitly rejected the request before execution.
   */
  payFailed(id: number, reason = 'the payout failed', opts: { clearIdempotencyKey?: boolean } = {}): Task {
    const t = this.must(id);
    if (opts.clearIdempotencyKey) delete t.idempotencyKey;
    this.hold(t, reason, t.submission);
    return t;
  }

  private hold(t: Task, reason: string, submission?: Submission): Outcome {
    t.status = 'awaiting_owner';
    t.holdReason = reason;
    if (submission) t.submission = submission;
    this.save(this.state);
    return submission ? { kind: 'await_owner', reason, submission } : { kind: 'await_owner', reason };
  }

  private startPaying(t: Task, submission: Submission): void {
    t.status = 'paying';
    t.submission = submission;
    delete t.holdReason;
    t.idempotencyKey ??= randomUUID();
    this.save(this.state);
  }

  private must(id: number): Task {
    const t = this.get(id);
    if (!t) throw new Error(`no task #${id}`);
    return t;
  }
}
