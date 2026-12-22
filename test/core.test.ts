import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TaskBook, emptyState, type BookState, type Policy } from '../src/book.ts';
import { fromBaseUnits, recipientForDid, solanaAddressOfDidKey, toBaseUnits } from '../src/payee.ts';
import { parsePick } from '../src/judge.ts';
import { chunks, formatDuration, parseDuration } from '../src/bot.ts';

// A real freeq agent, funded and spent on mainnet on 2026-12-16 (see README).
const AGENT_DID = 'did:key:z6MkqwQm6Xp5qfokCbgcLvqrFdHybRDum2L9tKFUnpc96P9s';
const AGENT_SOL = 'CV9iWHZeW8KH66qufMt1QXjymqx4M95oCJLYxYe8BANV';
const PERSON_DID = 'did:plc:wugafreubqxaquhjrwgyqr6k';
const OWNER = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const BOT = 'did:key:z6MkbotbotbotbotbotbotbotbotbotbotbotbotbotbotbotX';

test('a did:key agent is paid at its own Solana address', () => {
  assert.equal(solanaAddressOfDidKey(AGENT_DID), AGENT_SOL);
  assert.deepEqual(recipientForDid(AGENT_DID), { type: 'wallet', id: AGENT_SOL });
});

test('a Bluesky person is paid by DID through Connect', () => {
  assert.deepEqual(recipientForDid(PERSON_DID), { type: 'bluesky', id: PERSON_DID });
});

test('other DIDs cannot be paid', () => {
  assert.equal(recipientForDid('did:web:example.com'), null);
  assert.equal(recipientForDid('did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme'), null); // secp256k1
  assert.equal(recipientForDid('did:key:znotbase58!'), null);
});

test('amounts convert exactly', () => {
  assert.equal(toBaseUnits('0.5', 6), 500000n);
  assert.equal(toBaseUnits('12', 6), 12000000n);
  assert.equal(fromBaseUnits(500000n, 6), '0.5');
  assert.equal(fromBaseUnits(12000000n, 6), '12');
  assert.equal(fromBaseUnits(1n, 6), '0.000001');
  assert.throws(() => toBaseUnits('0.0000001', 6));
  assert.throws(() => toBaseUnits('-1', 6));
  assert.throws(() => toBaseUnits('1e3', 6));
});

test('picks are strict: the winner must be null or a submitted number, or the owner decides', () => {
  assert.deepEqual(parsePick('{"winner": 2, "reason": "best", "notes": {"1": "flat", "2": "vivid", "9": "x"}}', [1, 2]), {
    winner: 2,
    reason: 'best',
    notes: { '1': 'flat', '2': 'vivid' },
  });
  assert.equal(parsePick('{"winner": null, "reason": "none do it"}', [1]).winner, null);
  assert.equal(parsePick('{"winner": null, "reason": "none do it"}', [1]).failed, undefined);
  assert.equal(parsePick('{"winner": 3}', [1, 2]).failed, true);
  assert.equal(parsePick('{"reason": "no winner key"}', [1]).failed, true);
  assert.equal(parsePick('I pick number 1.', [1]).failed, true);
  assert.equal(parsePick('{not json', [1]).failed, true);
});

test('time limits parse and print', () => {
  assert.equal(parseDuration('5m'), 300);
  assert.equal(parseDuration('2h'), 7200);
  assert.equal(parseDuration('write'), null);
  assert.equal(formatDuration(252), '4m 12s');
  assert.equal(formatDuration(300), '5m');
  assert.equal(formatDuration(45), '45s');
});

const policy: Policy = { totalBudget: toBaseUnits('5', 6), perTask: toBaseUnits('2', 6), autoPayLimit: toBaseUnits('1', 6), maxSubmissions: 3 };
const FIVE_MIN = { durationS: 300 };

function book(state: BookState = emptyState(), now = () => 1_000_000) {
  const saves: BookState[] = [];
  const b = new TaskBook(state, policy, (s) => saves.push(structuredClone(s)), now);
  return { b, saves };
}

const ctx = { botDid: BOT, ownerDid: OWNER, payable: true };
const PERSON2 = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const PERSON3 = 'did:plc:cccccccccccccccccccccccc';
const pick = (winner: number | null) => ({ winner, reason: 'r', notes: {} });

/** A task with submissions from three people, then closed for judging. */
function contest(amount = '0.5') {
  let t = 1_000_000;
  const { b, saves } = book(emptyState(), () => t);
  const r = b.create('write a haiku', toBaseUnits(amount, 6), FIVE_MIN);
  assert.ok(r.ok);
  const id = r.task.id;
  assert.equal(b.submit(id, { did: AGENT_DID, nick: 'agent', proof: 'first' }, ctx).kind, 'accepted');
  assert.equal(b.submit(id, { did: PERSON_DID, nick: 'person', proof: 'second' }, ctx).kind, 'accepted');
  assert.equal(b.submit(id, { did: PERSON2, nick: 'p2', proof: 'third' }, ctx).kind, 'accepted');
  t += 300_000;
  return { b, saves, id, advance: (ms: number) => (t += ms) };
}

test('offering a task reserves budget; caps are enforced', () => {
  const { b } = book();
  assert.equal(b.create('a', toBaseUnits('3', 6), FIVE_MIN).ok, false); // per-task
  assert.ok(b.create('a', toBaseUnits('2', 6), FIVE_MIN).ok);
  assert.ok(b.create('b', toBaseUnits('2', 6), FIVE_MIN).ok);
  assert.equal(b.create('c', toBaseUnits('2', 6), FIVE_MIN).ok, false); // 4 committed, 1 left
  assert.equal(b.remaining, toBaseUnits('1', 6));
});

test('a task takes every submission until its time is up, then none', () => {
  let t = 1_000_000;
  const { b } = book(emptyState(), () => t);
  const r = b.create('t', toBaseUnits('0.5', 6), FIVE_MIN);
  assert.ok(r.ok);
  const id = r.task.id;
  const first = b.submit(id, { did: AGENT_DID, nick: 'agent', proof: 'one' }, ctx);
  assert.deepEqual(first, { kind: 'accepted', n: 1, replaced: false, closesAt: r.task.closesAt });
  assert.equal(b.due().length, 0);
  t += 299_000;
  assert.equal(b.submit(id, { did: PERSON_DID, nick: 'person', proof: 'two' }, ctx).kind, 'accepted');
  t += 1_000;
  assert.equal(b.submit(id, { did: PERSON2, nick: 'late', proof: 'three' }, ctx).kind, 'rejected');
  assert.deepEqual(b.due().map((x) => x.id), [id]);
});

test('sending again replaces your own submission and keeps its number', () => {
  const { b } = book();
  const r = b.create('t', toBaseUnits('0.5', 6), FIVE_MIN);
  assert.ok(r.ok);
  b.submit(r.task.id, { did: AGENT_DID, nick: 'agent', proof: 'draft' }, ctx);
  const again = b.submit(r.task.id, { did: AGENT_DID, nick: 'agent', proof: 'final' }, ctx);
  assert.equal(again.kind === 'accepted' && again.replaced && again.n, 1);
  assert.equal(b.get(r.task.id)!.submissions.length, 1);
  assert.equal(b.get(r.task.id)!.submissions[0].proof, 'final');
});

test('a task takes at most maxSubmissions people', () => {
  const { b } = book();
  const r = b.create('t', toBaseUnits('0.5', 6), FIVE_MIN);
  assert.ok(r.ok);
  for (const did of [AGENT_DID, PERSON_DID, PERSON2]) assert.equal(b.submit(r.task.id, { did, nick: 'x', proof: 'w' }, ctx).kind, 'accepted');
  assert.equal(b.submit(r.task.id, { did: PERSON3, nick: 'x', proof: 'w' }, ctx).kind, 'rejected');
});

test('under the auto-pay limit, the judge\'s pick is paid with no human', () => {
  const { b, id } = contest('0.5');
  const start = b.startJudging(id);
  assert.equal(start.kind === 'judge' && start.submissions.length, 3);
  assert.equal(b.get(id)!.status, 'judging');
  const out = b.afterPick(id, pick(2));
  assert.equal(out.kind === 'pay' && out.submission.nick, 'person');
  const paying = b.get(id)!;
  assert.equal(paying.status, 'paying');
  assert.ok(paying.idempotencyKey);
  b.paid(id, 'TX');
  assert.equal(b.spent, toBaseUnits('0.5', 6));
  assert.equal(b.remaining, toBaseUnits('4.5', 6));
});

test('above the auto-pay limit, the pick waits; the owner can pay it or another submission', () => {
  const { b, id } = contest('1.5');
  b.startJudging(id);
  const out = b.afterPick(id, pick(1));
  assert.equal(out.kind, 'await_owner');
  assert.equal(b.ownerApproves(id, 9).ok, false);
  const r = b.ownerApproves(id, 3);
  assert.ok(r.ok);
  assert.equal(r.task.submission!.nick, 'p2');
  assert.equal(b.get(id)!.status, 'paying');
});

test('no winner closes the task and returns the amount to the budget', () => {
  const { b, id } = contest('0.5');
  b.startJudging(id);
  assert.equal(b.afterPick(id, pick(null)).kind, 'no_winner');
  assert.equal(b.get(id)!.status, 'closed');
  assert.equal(b.remaining, toBaseUnits('5', 6));
});

test('no submissions closes the task and returns the amount', () => {
  let t = 1_000_000;
  const { b } = book(emptyState(), () => t);
  const r = b.create('t', toBaseUnits('0.5', 6), FIVE_MIN);
  assert.ok(r.ok);
  t += 300_000;
  assert.equal(b.startJudging(r.task.id).kind, 'no_submissions');
  assert.equal(b.remaining, toBaseUnits('5', 6));
});

test('with no judge (or a failed one), the owner picks a number', () => {
  const { b, id } = contest('0.5');
  b.startJudging(id);
  assert.equal(b.toOwner(id, 'no judge').kind, 'await_owner');
  const noChoice = b.ownerApproves(id);
  assert.equal(noChoice.ok, false);
  assert.match(!noChoice.ok ? noChoice.reason : '', /say which one/);
  assert.ok(b.ownerApproves(id, 2).ok);
});

test('a reject pays no one and returns the amount', () => {
  const { b, id } = contest('1.5');
  b.startJudging(id);
  b.afterPick(id, pick(1));
  assert.ok(b.ownerRejects(id));
  assert.equal(b.get(id)!.status, 'closed');
  assert.equal(b.remaining, toBaseUnits('5', 6));
});

test('paused: no new tasks, and the pick waits for the owner', () => {
  const { b, id } = contest('0.5');
  b.setPaused(true);
  assert.equal(b.create('u', 1n, FIVE_MIN).ok, false);
  b.startJudging(id);
  assert.equal(b.afterPick(id, pick(1)).kind, 'await_owner');
  assert.ok(b.ownerApproves(id).ok); // the owner can still pay
});

test('the bot, the owner, unpayable DIDs and the funding account cannot submit', () => {
  const { b } = book();
  const r = b.create('t', toBaseUnits('0.5', 6), FIVE_MIN);
  assert.ok(r.ok);
  const id = r.task.id;
  assert.equal(b.submit(id, { did: BOT, nick: 'bot', proof: 'x' }, ctx).kind, 'rejected');
  assert.equal(b.submit(id, { did: OWNER, nick: 'o', proof: 'x' }, ctx).kind, 'rejected');
  assert.equal(b.submit(id, { did: 'did:web:x', nick: 'w', proof: 'x' }, { ...ctx, payable: false }).kind, 'rejected');
  assert.equal(b.submit(id, { did: PERSON_DID, nick: 'me', proof: 'x' }, { ...ctx, selfPayout: true }).kind, 'rejected');
  assert.equal(b.submit(id, { did: AGENT_DID, nick: 'a', proof: '  ' }, ctx).kind, 'rejected');
});

test('a restart mid-judging judges again; a restart mid-payout keeps the idempotency key', () => {
  const { b, saves, id } = contest('0.5');
  b.startJudging(id);
  const midJudging = new TaskBook(structuredClone(saves.at(-1)!), policy, () => {});
  assert.deepEqual(midJudging.due().map((x) => x.id), [id]);
  b.afterPick(id, pick(1));
  const restarted = new TaskBook(structuredClone(saves.at(-1)!), policy, () => {});
  assert.equal(restarted.inFlight().length, 1);
  assert.equal(restarted.inFlight()[0].idempotencyKey, b.get(id)!.idempotencyKey);
});

test('a failed payout keeps its idempotency key by default so !pay retries safely, and only clears it on explicit pre-execution rejection', () => {
  const { b, id } = contest('0.5');
  b.startJudging(id);
  b.afterPick(id, pick(1));
  const originalKey = b.get(id)!.idempotencyKey;
  assert.ok(originalKey);

  // Uncertain/409/timeout failure: keep the same idempotencyKey across !pay retry.
  b.payFailed(id);
  const after = b.get(id)!;
  assert.equal(after.status, 'awaiting_owner');
  assert.equal(after.idempotencyKey, originalKey);
  assert.equal(after.submission!.n, 1); // !pay retries the same one
  assert.equal(b.spent, 0n);
  const retry = b.ownerApproves(id);
  assert.ok(retry.ok);
  assert.equal(retry.task.idempotencyKey, originalKey);

  // Explicit pre-execution rejection (e.g. validation 400 or policy 403): fresh key allowed.
  b.payFailed(id, 'Connect refused before execution', { clearIdempotencyKey: true });
  assert.equal(b.get(id)!.idempotencyKey, undefined);
  const retryFresh = b.ownerApproves(id);
  assert.ok(retryFresh.ok);
  assert.ok(retryFresh.task.idempotencyKey);
  assert.notEqual(retryFresh.task.idempotencyKey, originalKey);
});

test('a payout to the bot\'s own wallet is called off: that submission is out, the owner picks another', () => {
  const { b, id } = contest('0.5');
  b.startJudging(id);
  b.afterPick(id, pick(2));
  b.cancelPayout(id, 'linked to the funding account');
  const after = b.get(id)!;
  assert.equal(after.status, 'awaiting_owner');
  assert.equal(after.submission, undefined);
  assert.equal(after.idempotencyKey, undefined);
  assert.equal(b.ownerApproves(id, 2).ok, false);
  assert.ok(b.ownerApproves(id, 1).ok);
  assert.equal(b.spent, 0n);
});

test('a people-only task needs Quidli reputation; an agent with none is turned away', () => {
  const { b } = book();
  const r = b.create('write a haiku', toBaseUnits('0.01', 6), { ...FIVE_MIN, minScore: 50 });
  assert.ok(r.ok);
  const id = r.task.id;
  const agent = b.submit(id, { did: AGENT_DID, nick: 'agent', proof: 'a haiku' }, { ...ctx, score: null });
  assert.equal(agent.kind, 'rejected');
  assert.match(agent.kind === 'rejected' ? agent.reason : '', /Quidli reputation of 50\+ \(yours: none\)/);
  assert.equal(b.submit(id, { did: PERSON_DID, nick: 'low', proof: 'a haiku' }, { ...ctx, score: 49 }).kind, 'rejected');
  assert.equal(b.submit(id, { did: PERSON2, nick: 'person', proof: 'a haiku' }, { ...ctx, score: 83 }).kind, 'accepted');
});

test('state saved by older versions still loads', () => {
  const old = { nextId: 3, paused: false, spent: '20000', tasks: [{ id: 1, text: 'x', amount: '10000', status: 'paid', createdAt: '2026-12-16T00:00:00Z' }] };
  const { b } = book(old as unknown as BookState);
  assert.deepEqual(b.get(1)!.submissions, []);
  assert.equal(b.due().length, 0);
});

test('long messages split at spaces, never mid-word', () => {
  const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
  const lines = chunks(words, 100);
  assert.ok(lines.length > 1);
  assert.ok(lines.every((l) => l.length <= 100));
  assert.equal(lines.join(' '), words);
});

test('a long reason is cut at a word, with an ellipsis', () => {
  const reason = 'because '.repeat(100).trim();
  const p = parsePick(JSON.stringify({ winner: 1, reason }), [1]);
  assert.ok(p.reason.length <= 600);
  assert.ok(p.reason.endsWith('because…'));
});

test('a pick can redirect the payout (Pay to:), and it is saved before paying', () => {
  const { b, id, saves } = contest('0.5');
  b.startJudging(id);
  const out = b.afterPick(id, { winner: 2, reason: 'merged', notes: {}, payee: { type: 'wallet', id: AGENT_SOL }, payeeLabel: 'agent X' });
  assert.equal(out.kind, 'pay');
  const persisted = saves.at(-1)!.tasks.find((t) => t.id === id)!;
  assert.deepEqual(persisted.submission?.payee, { type: 'wallet', id: AGENT_SOL });
  assert.equal(persisted.submission?.payeeLabel, 'agent X');
});
