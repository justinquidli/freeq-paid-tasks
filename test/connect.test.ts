import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectClient, explainDropError } from '../src/connect.ts';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const reply = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

test('balance reads SOL and the token; a missing asset is zero', async () => {
  const c = new ConnectClient('k', 'https://x', reply({ walletAddress: 'W', assets: [{ tokenContract: null, balanceInWei: '44052291' }, { tokenContract: USDC, balanceInWei: '1800694' }] }));
  assert.deepEqual(await c.balance(USDC), { ok: true, balance: { walletAddress: 'W', sol: 44052291n, token: 1800694n } });
  const none = await c.balance('OtherMint111111111111111111111111111111111');
  assert.ok(none.ok && none.balance.token === 0n);
});

test('a rejected key is reported as such', async () => {
  const r = await new ConnectClient('bad', 'https://x', reply({ message: 'Invalid API key' }, 401)).balance(USDC);
  assert.deepEqual(r, { ok: false, error: 'Invalid API key', keyRejected: true });
});

test("a key whose limits exclude the token says so in Connect's words", async () => {
  const r = await new ConnectClient('k', 'https://x', reply({ message: 'This API key is not allowed to send this token on chainId 1399811149' }, 403)).drop({
    recipient: { type: 'wallet', id: 'A' },
    amount: 1n,
    tokenContract: USDC,
    idempotencyKey: 'i',
  });
  assert.ok(!r.ok);
  assert.match(r.error, /this API key's limits don't allow this token/);
  assert.equal(r.retryable, false);
});

test('solanaWalletOf: a wallet recipient is its own address, with no call to Connect', async () => {
  const c = new ConnectClient('k', 'https://x', (async () => { throw new Error('must not be called'); }) as unknown as typeof fetch);
  assert.deepEqual(await c.solanaWalletOf({ type: 'wallet', id: 'AGENT' }), { ok: true, wallet: 'AGENT' });
});

test('solanaWalletOf: a Bluesky recipient resolves through /lookup; still provisioning means not the payer', async () => {
  const done = new ConnectClient('k', 'https://x', reply({ status: 'completed', results: [{ solWalletAddress: 'W' }] }));
  assert.deepEqual(await done.solanaWalletOf({ type: 'bluesky', id: 'did:plc:x' }), { ok: true, wallet: 'W' });
  const pending = new ConnectClient('k', 'https://x', reply({ status: 'processing' }));
  assert.deepEqual(await pending.solanaWalletOf({ type: 'bluesky', id: 'did:plc:x' }), { ok: true, wallet: null });
});

test("Connect's error text is mapped to the words people see in Connect", () => {
  assert.match(explainDropError('Smart Send is disabled'), /^Payments is off for this account\. Turn it on at connect\.quidli\.xyz\/agents/);
  assert.match(explainDropError('Payments are off'), /^Payments is off/);
  assert.equal(explainDropError('No active delegation on chainId 42220'), 'chain 42220 needs an onchain rule');
  assert.match(explainDropError('This API key is not allowed to send this token'), /limits/);
  assert.equal(explainDropError('Insufficient balance'), 'Insufficient balance');
});

const sampleDrop = { recipient: { type: 'wallet' as const, id: 'A' }, amount: 1n, tokenContract: USDC, idempotencyKey: 'idem-1' };

test('drop handles HTTP 200 and HTTP 409 idempotency replay responses without double-paying', async () => {
  const ok200 = await new ConnectClient('k', 'https://x', reply({ transferHash: 'tx200' }, 200)).drop(sampleDrop);
  assert.deepEqual(ok200, { ok: true, transferHash: 'tx200' });

  const replayWithHash = await new ConnectClient('k', 'https://x', reply({ transferHash: 'tx409', status: 'success' }, 409)).drop(sampleDrop);
  assert.deepEqual(replayWithHash, { ok: true, transferHash: 'tx409', alreadyPaid: true });

  const replayCompletedMsg = await new ConnectClient(
    'k',
    'https://x',
    reply({ statusCode: 409, message: 'Auto-drop with this idempotency key already exists (status: success)' }, 409),
  ).drop(sampleDrop);
  assert.deepEqual(replayCompletedMsg, { ok: true, transferHash: '', alreadyPaid: true });

  const replayPending = await new ConnectClient(
    'k',
    'https://x',
    reply({ statusCode: 409, message: 'Auto-drop with this idempotency key already exists (status: pending)' }, 409),
  ).drop(sampleDrop);
  assert.equal(replayPending.ok, false);
  if (!replayPending.ok) {
    assert.equal(replayPending.retryable, true);
    assert.equal(replayPending.rejectedBeforeExecution, undefined);
  }

  const replayFailed = await new ConnectClient(
    'k',
    'https://x',
    reply({ statusCode: 409, message: 'Auto-drop with this idempotency key already exists (status: failed)' }, 409),
  ).drop(sampleDrop);
  assert.equal(replayFailed.ok, false);
  if (!replayFailed.ok) {
    assert.equal(replayFailed.retryable, false);
    assert.equal(replayFailed.rejectedBeforeExecution, undefined);
  }
});

test('drop marks only explicit pre-execution rejections as safe to clear idempotencyKey', async () => {
  const validation400 = await new ConnectClient('k', 'https://x', reply({ message: ['amountInWeiPerRecipient must be a number string'] }, 400)).drop(sampleDrop);
  assert.equal(validation400.ok, false);
  if (!validation400.ok) assert.equal(validation400.rejectedBeforeExecution, true);

  const transferFailed400 = await new ConnectClient('k', 'https://x', reply({ message: 'Transfer failed' }, 400)).drop(sampleDrop);
  assert.equal(transferFailed400.ok, false);
  if (!transferFailed400.ok) assert.equal(transferFailed400.rejectedBeforeExecution, undefined);
});
