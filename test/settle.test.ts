import { test } from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { ConnectClient } from '../src/connect.ts';
import { Judge } from '../src/judge.ts';
import { solanaAddressOfDidKey } from '../src/payee.ts';
import {
  checkBidderReputation,
  nextActionFor,
  parsePrice,
  resolveConnectBaseUrl,
  resolveTokenContract,
  settlementFor,
  settleOnce,
  type ActionDetail,
  type ActionEvent,
  type SettledStore,
} from '../src/settle.ts';
import { signerFromSeed } from '../src/signing.ts';

const OWNER = 'did:plc:wugafreubqxaquhjrwgyqr6k';
const HUMAN_WORKER = 'did:plc:k2n3e2vsihf3farequ44t5j7';
const agentKey = signerFromSeed(new Uint8Array(32).fill(9));
const AGENT_WORKER = `did:key:z${bs58.encode(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(agentKey.publicKey, 'base64url')]))}`;
const USDC = { symbol: 'USDC', decimals: 6, contract: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' };

function ev(eventId: string, actorDid: string, fields: Record<string, string>): ActionEvent {
  return {
    actor_did: actorDid,
    event_id: eventId,
    canonical: JSON.stringify({ act: 'bounty', from: actorDid, id: eventId, target: '#paid-tasks', ...fields }),
    confirm_state: 'confirmed',
    signature: 'ed25519:test:sig',
    timestamp: 1797137600,
    venue: '#paid-tasks',
  };
}

function detail(events: ActionEvent[], assignee: string | null = AGENT_WORKER): ActionDetail {
  return {
    act_id: '01BOUNTY000000000000000001',
    venue: '#paid-tasks',
    task: {
      act_id: '01BOUNTY000000000000000001',
      kind: 'bounty',
      offerer: OWNER,
      assignee,
      state: 'completed',
      venue: '#paid-tasks',
      updated: 1797137600,
    },
    events,
  };
}

test('parsePrice parses matching token symbol and rejects mismatches or non-positive values', () => {
  assert.equal(parsePrice('0.01 USDC', USDC), 10_000n);
  assert.equal(parsePrice(' 1.5 usdc ', USDC), 1_500_000n);
  assert.equal(parsePrice('25 USD', USDC), null);
  assert.equal(parsePrice('0 USDC', USDC), null);
  assert.equal(parsePrice('-1 USDC', USDC), null);
  assert.equal(parsePrice('0.01', USDC), null);
});

test('settlementFor settles on owner accept-work using awarded bid price and pays did:key wallet', () => {
  const d = detail([
    ev('01BOUNTY000000000000000001', OWNER, { 'act-verb': 'offer', 'act-title': 'fix typo', 'act-price': '0.02 USDC' }),
    ev('01BID000000000000000000001', AGENT_WORKER, { 'act-verb': 'bid', 'act-bid': '0.01 USDC' }),
    ev('01AWARD0000000000000000001', OWNER, { 'act-verb': 'award', 'act-accepts': '01BID000000000000000000001' }),
    ev('01SUB000000000000000000001', AGENT_WORKER, { 'act-verb': 'submit' }),
    ev('01ACC000000000000000000001', OWNER, { 'act-verb': 'accept-work' }),
  ]);
  const r = settlementFor(d, { ownerDid: OWNER, token: USDC, maxPayout: 10_000n });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.plan.amount, 10_000n);
    assert.equal(r.plan.title, 'fix typo');
    assert.deepEqual(r.plan.recipient, { type: 'wallet', id: solanaAddressOfDidKey(AGENT_WORKER)! });
  }
});

test('settlementFor falls back to offer price and pays Bluesky human DID', () => {
  const d = detail(
    [
      ev('01BOUNTY000000000000000001', OWNER, { 'act-verb': 'offer', 'act-title': 'review doc', 'act-price': '0.01 USDC' }),
      ev('01ACC000000000000000000001', OWNER, { 'act-verb': 'accept-work' }),
    ],
    HUMAN_WORKER,
  );
  const r = settlementFor(d, { ownerDid: OWNER, token: USDC, maxPayout: 10_000n });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.plan.recipient, { type: 'bluesky', id: HUMAN_WORKER });
});

test('settlementFor rejects missing accept-work, non-owner accept-work, and over-cap prices', () => {
  const offer = ev('01BOUNTY000000000000000001', OWNER, { 'act-verb': 'offer', 'act-price': '0.01 USDC' });
  assert.equal(settlementFor(detail([offer]), { ownerDid: OWNER, token: USDC, maxPayout: 10_000n }).ok, false);
  assert.equal(
    settlementFor(detail([offer, ev('01ACC', AGENT_WORKER, { 'act-verb': 'accept-work' })]), { ownerDid: OWNER, token: USDC, maxPayout: 10_000n }).ok,
    false,
  );
  const pricey = ev('01BOUNTY000000000000000001', OWNER, { 'act-verb': 'offer', 'act-price': '0.05 USDC' });
  assert.equal(
    settlementFor(detail([pricey, ev('01ACC', OWNER, { 'act-verb': 'accept-work' })]), { ownerDid: OWNER, token: USDC, maxPayout: 10_000n }).ok,
    false,
  );
});

test('settleOnce pays once, saves idempotencyKey before paying, and skips on subsequent polls', async () => {
  const d = detail([
    ev('01BOUNTY000000000000000001', OWNER, { 'act-verb': 'offer', 'act-title': 'tiny fix', 'act-price': '0.01 USDC' }),
    ev('01ACC000000000000000000001', OWNER, { 'act-verb': 'accept-work' }),
  ]);

  const fetchImpl = (async (url: string) => {
    if (url.endsWith('/api/v1/actions')) return new Response(JSON.stringify({ tasks: [d.task] }));
    if (url.includes(d.act_id)) return new Response(JSON.stringify(d));
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  let drops = 0;
  let savedPendingBeforeDrop = false;
  const store: SettledStore = {};
  const connectFetch = (async () => {
    drops++;
    savedPendingBeforeDrop = store[d.act_id]?.status === 'pending' && Boolean(store[d.act_id]?.idempotencyKey);
    return new Response(JSON.stringify({ transferHash: 'txHash123' }), { status: 201 });
  }) as unknown as typeof fetch;

  const announced: string[] = [];
  const deps = {
    apiBase: 'https://irc.freeq.at',
    ownerDid: OWNER,
    channels: ['#paid-tasks'],
    token: USDC,
    maxPayout: 10_000n,
    dryRun: false,
    connect: new ConnectClient('key', 'https://connect.test', connectFetch),
    store,
    saveStore: () => {},
    announce: (_venue: string, line: string) => announced.push(line),
    log: () => {},
    fetchImpl,
  };

  await settleOnce(deps);
  await settleOnce(deps); // second poll must not pay again

  assert.equal(drops, 1);
  assert.equal(savedPendingBeforeDrop, true);
  assert.equal(store[d.act_id]?.status, 'paid');
  assert.equal(store[d.act_id]?.transferHash, 'txHash123');
  assert.equal(announced.length, 1);
  assert.match(announced[0], /solscan\.io\/tx\/txHash123/);
});

test('nextActionFor selects award on eligible bid, skipping over-cap and self bids', () => {
  const offer = ev('01BOUNTY000000000000000001', OWNER, { 'act-verb': 'offer', 'act-title': 'summarize', 'act-price': '0.01 USDC' });
  const overCap = ev('01BID_HI', AGENT_WORKER, { 'act-verb': 'bid', 'act-bid': '0.05 USDC' });
  const selfBid = ev('01BID_SELF', OWNER, { 'act-verb': 'bid', 'act-bid': '0.01 USDC' });
  const goodBid = ev('01BID_OK', AGENT_WORKER, { 'act-verb': 'bid', 'act-bid': '0.01 USDC' });

  const d = detail([offer, overCap, selfBid, goodBid], null);
  d.task.state = 'open';
  const a = nextActionFor(d, { offererDid: OWNER, token: USDC, maxPayout: 10_000n });
  assert.equal(a.kind, 'award');
  if (a.kind === 'award') {
    assert.equal(a.bidEventId, '01BID_OK');
    assert.equal(a.bidderDid, AGENT_WORKER);
    assert.equal(a.amount, 10_000n);
  }
});

test('settleOnce auto loop: award once, revise on rejected submit, accept-work and pay on approved submit', async () => {
  const actId = '01BOUNTY000000000000000001';
  const offer = ev(actId, OWNER, { 'act-verb': 'offer', 'act-title': 'one sentence summary', 'act-price': '0.01 USDC' });
  const bid = ev('01BID1', AGENT_WORKER, { 'act-verb': 'bid', 'act-bid': '0.01 USDC' });
  const award = ev('01AWARD1', OWNER, { 'act-verb': 'award', 'act-accepts': '01BID1' });
  const badSub = ev('01SUB1', AGENT_WORKER, { 'act-verb': 'submit', 'act-note': 'idk' });
  const goodSub = ev('01SUB2', AGENT_WORKER, { 'act-verb': 'submit', 'act-note': 'A bounty goes offer, bid, award, submit, accept-work.' });

  let currentDetail = detail([offer, bid], null);
  currentDetail.task.state = 'open';

  const fetchImpl = (async (url: string) => {
    if (url.endsWith('/api/v1/actions')) return new Response(JSON.stringify({ tasks: [currentDetail.task] }));
    if (url.includes(actId)) return new Response(JSON.stringify(currentDetail));
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  const verdicts = ['{"approve": false, "reason": "too vague"}', '{"approve": true, "reason": "accurate summary"}'];
  let judgeCalls = 0;
  const judge = new Judge(
    { baseUrl: 'http://mock', model: 'test' },
    (async () => new Response(JSON.stringify({ choices: [{ message: { content: verdicts[judgeCalls++] } }] }))) as unknown as typeof fetch,
  );

  const sent: Array<{ verb: string; fields: Record<string, string> }> = [];
  let drops = 0;
  const store: SettledStore = {};
  const deps = {
    apiBase: 'https://irc.freeq.at',
    ownerDid: OWNER,
    channels: ['#paid-tasks'],
    token: USDC,
    maxPayout: 10_000n,
    dryRun: false,
    auto: true,
    judge,
    sendAct: (_venue: string, verb: string, _taskId: string, fields: Record<string, string>) => sent.push({ verb, fields }),
    connect: new ConnectClient(
      'key',
      'https://connect.test',
      (async () => {
        drops++;
        return new Response(JSON.stringify({ transferHash: 'txAuto999' }), { status: 201 });
      }) as unknown as typeof fetch,
    ),
    store,
    saveStore: () => {},
    announce: () => {},
    log: () => {},
    fetchImpl,
  };

  // Poll 1 & 2: award emitted once even before server reflects it.
  await settleOnce(deps);
  await settleOnce(deps);
  assert.deepEqual(sent, [{ verb: 'award', fields: { accepts: '01BID1' } }]);

  // Poll 3: bad submit -> revise, no payout.
  currentDetail = detail([offer, bid, award, badSub], AGENT_WORKER);
  await settleOnce(deps);
  await settleOnce(deps); // already reviewed, must not re-call judge
  assert.equal(judgeCalls, 1);
  assert.equal(drops, 0);
  assert.equal(sent[1]?.verb, 'revise');

  // Poll 4: good submit -> accept-work + pay once.
  currentDetail = detail([offer, bid, award, badSub, goodSub], AGENT_WORKER);
  await settleOnce(deps);
  await settleOnce(deps);
  assert.equal(judgeCalls, 2);
  assert.equal(drops, 1);
  assert.equal(sent[2]?.verb, 'accept-work');
  assert.equal(store[actId]?.status, 'paid');
  assert.equal(store[actId]?.transferHash, 'txAuto999');
});

test('reputation gate skips unverified/low-rep agent bids once and awards verified owner agent with clear UX copy', async () => {
  const actId = '01BOUNTY000000000000000001';
  const unverifiedKey = signerFromSeed(new Uint8Array(32).fill(4));
  const UNVERIFIED_AGENT = `did:key:z${bs58.encode(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(unverifiedKey.publicKey, 'base64url')]))}`;
  const lowRepKey = signerFromSeed(new Uint8Array(32).fill(5));
  const LOW_REP_AGENT = `did:key:z${bs58.encode(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(lowRepKey.publicKey, 'base64url')]))}`;
  const LOW_REP_OWNER = 'did:plc:lowrepowner0000000000000';

  const offer = ev(actId, OWNER, { 'act-verb': 'offer', 'act-title': 'summarize', 'act-price': '0.01 USDC' });
  const bidUnverified = ev('01BID_UNV', UNVERIFIED_AGENT, { 'act-verb': 'bid', 'act-bid': '0.01 USDC' });
  const bidLowRep = ev('01BID_LOW', LOW_REP_AGENT, { 'act-verb': 'bid', 'act-bid': '0.01 USDC' });
  const bidGood = ev('01BID_GOOD', AGENT_WORKER, { 'act-verb': 'bid', 'act-bid': '0.01 USDC' });

  const d = detail([offer, bidUnverified, bidLowRep, bidGood], null);
  d.task.state = 'open';

  const fetchImpl = (async (url: string) => {
    if (url.endsWith('/api/v1/actions')) return new Response(JSON.stringify({ tasks: [d.task] }));
    if (url.includes(actId)) return new Response(JSON.stringify(d));
    if (url.includes(encodeURIComponent(UNVERIFIED_AGENT))) return new Response(JSON.stringify({ provenance: { _verified: false } }));
    if (url.includes(encodeURIComponent(LOW_REP_AGENT))) {
      return new Response(JSON.stringify({ provenance: { _verified: true, creator_did: LOW_REP_OWNER } }));
    }
    if (url.includes(encodeURIComponent(AGENT_WORKER))) {
      return new Response(JSON.stringify({ provenance: { _verified: true, creator_did: HUMAN_WORKER } }));
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  const connect = new ConnectClient(
    'key',
    'https://connect.test',
    (async (url: string) => {
      if (url.includes(encodeURIComponent(LOW_REP_OWNER))) return new Response(JSON.stringify({ quidliScore: 20 }));
      if (url.includes(encodeURIComponent(HUMAN_WORKER))) return new Response(JSON.stringify({ quidliScore: 66 }));
      return new Response(JSON.stringify({ quidliScore: null }));
    }) as unknown as typeof fetch,
  );

  // Direct helper check on low-rep owner
  const lowCheck = await checkBidderReputation(LOW_REP_AGENT, { apiBase: 'https://irc.freeq.at', connect, minReputation: 50, fetchImpl });
  assert.equal(lowCheck.ok, false);
  if (!lowCheck.ok) assert.match(lowCheck.reason, /Quidli reputation 20 is below 50/);

  const sent: Array<{ verb: string; fields: Record<string, string>; humanText: string }> = [];
  const announced: string[] = [];
  const store: SettledStore = {};
  const deps = {
    apiBase: 'https://irc.freeq.at',
    ownerDid: OWNER,
    channels: ['#paid-tasks'],
    token: USDC,
    maxPayout: 10_000n,
    minReputation: 50,
    dryRun: false,
    auto: true,
    sendAct: (_venue: string, verb: string, _taskId: string, fields: Record<string, string>, humanText: string) => sent.push({ verb, fields, humanText }),
    connect,
    store,
    saveStore: () => {},
    announce: (_venue: string, line: string) => announced.push(line),
    log: () => {},
    fetchImpl,
  };

  // Poll 1: skips unverified agent once
  await settleOnce(deps);
  // Poll 2: skips low-rep agent once
  await settleOnce(deps);
  // Poll 3: awards verified agent with owner reputation 66
  await settleOnce(deps);

  assert.equal(announced.length, 2);
  assert.match(announced[0], /no verified owner record/);
  assert.match(announced[1], /Quidli reputation 20 is below 50/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].verb, 'award');
  assert.equal(sent[0].fields.accepts, '01BID_GOOD');
  assert.match(sent[0].humanText, /verified owner, Quidli reputation 66/);
});

test('env resolvers support TOKEN_MINT/TOKEN_CONTRACT (with SOL -> null) and CONNECT_BASE_URL/CONNECT_API_URL', () => {
  assert.equal(resolveTokenContract({ TOKEN_MINT: 'SOL' }), null);
  assert.equal(resolveTokenContract({ TOKEN_CONTRACT: 'sol' }), null);
  assert.equal(resolveTokenContract({ TOKEN_MINT: 'MintA', TOKEN_CONTRACT: 'MintB' }), 'MintA');
  assert.equal(resolveTokenContract({ TOKEN_CONTRACT: 'MintB' }), 'MintB');
  assert.equal(resolveTokenContract({}), 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

  assert.equal(resolveConnectBaseUrl({ CONNECT_BASE_URL: 'https://a.test', CONNECT_API_URL: 'https://b.test' }), 'https://a.test');
  assert.equal(resolveConnectBaseUrl({ CONNECT_API_URL: 'https://b.test' }), 'https://b.test');
  assert.equal(resolveConnectBaseUrl({}), 'https://api.connect.quid.li');
});

test('settleOnce enforces budgetTotal, blocks self-payout, and handles 409 already-paid replay', async () => {
  const b1 = detail([
    ev('01B1', OWNER, { 'act-verb': 'offer', 'act-title': 'first', 'act-price': '0.01 USDC' }),
    ev('01A1', OWNER, { 'act-verb': 'accept-work' }),
  ]);
  b1.act_id = '01B1';
  b1.task.act_id = '01B1';

  const b2 = detail([
    ev('01B2', OWNER, { 'act-verb': 'offer', 'act-title': 'second', 'act-price': '0.01 USDC' }),
    ev('01A2', OWNER, { 'act-verb': 'accept-work' }),
  ]);
  b2.act_id = '01B2';
  b2.task.act_id = '01B2';

  const fetchImpl = (async (url: string) => {
    if (url.endsWith('/api/v1/actions')) return new Response(JSON.stringify({ tasks: [b1.task, b2.task] }));
    if (url.includes('01B1')) return new Response(JSON.stringify(b1));
    if (url.includes('01B2')) return new Response(JSON.stringify(b2));
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  // 1. Self-payout check blocks paying ownWallet without calling /drop.
  let drops = 0;
  const selfStore: SettledStore = {};
  const ownWallet = solanaAddressOfDidKey(AGENT_WORKER)!;
  await settleOnce({
    apiBase: 'https://irc.freeq.at',
    ownerDid: OWNER,
    channels: ['#paid-tasks'],
    token: USDC,
    maxPayout: 10_000n,
    ownWallet,
    dryRun: false,
    connect: new ConnectClient('k', 'https://connect.test', (async () => {
      drops++;
      return new Response(JSON.stringify({ transferHash: 'shouldNotRun' }), { status: 201 });
    }) as unknown as typeof fetch),
    store: selfStore,
    saveStore: () => {},
    log: () => {},
    fetchImpl,
  });
  assert.equal(drops, 0);
  assert.equal(selfStore['01B1']?.status, 'failed');

  // 2. Cumulative budgetTotal allows b1 (handled via 409 already-paid replay) and blocks b2.
  const budgetStore: SettledStore = {};
  await settleOnce({
    apiBase: 'https://irc.freeq.at',
    ownerDid: OWNER,
    channels: ['#paid-tasks'],
    token: USDC,
    maxPayout: 10_000n,
    budgetTotal: 10_000n,
    ownWallet: 'DifferentOwnWallet11111111111111111111111111',
    dryRun: false,
    connect: new ConnectClient('k', 'https://connect.test', (async () => {
      drops++;
      return new Response(
        JSON.stringify({ statusCode: 409, message: 'Auto-drop with this idempotency key already exists (status: success)' }),
        { status: 409 },
      );
    }) as unknown as typeof fetch),
    store: budgetStore,
    saveStore: () => {},
    log: () => {},
    fetchImpl,
  });
  assert.equal(drops, 1);
  assert.equal(budgetStore['01B1']?.status, 'paid');
  assert.equal(budgetStore['01B2'], undefined);
});
