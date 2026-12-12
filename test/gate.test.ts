/*
 * Behaviour tests. Every rule in docs/design.md that can be violated has a case here, and each
 * failure asserts its code rather than a message.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createMemoryAudit,
  createMemoryStore,
  createTicketGate,
  defineActions,
  defineRequirementSets,
  defineVerificationGroups,
  TicketError,
  type ActionSpec,
  type AuditSink,
  type ResolveHook,
} from '../src/index.ts';

const groups = defineVerificationGroups({
  confirm: { anyOf: ['captcha'] },
  strongConfirm: { anyOf: ['email', 'totp'], fresh: true },
});
const sets = defineRequirementSets({ destructive: { groups: ['confirm', 'strongConfirm'] } }, groups);

interface Harness {
  gate: ReturnType<typeof createTicketGate>;
  advance(ms: number): void;
  audit: ReturnType<typeof createMemoryAudit>;
  redeems: unknown[];
}

function harness(specs: Record<string, ActionSpec>, options: {
  hooks?: ResolveHook[];
  audit?: AuditSink;
  ttlMs?: number;
  recentMs?: number;
} = {}): Harness {
  let clock = 1_000_000;
  const audit = createMemoryAudit();
  const redeems: unknown[] = [];
  const wrapped: Record<string, ActionSpec> = {};
  for (const [name, spec] of Object.entries(specs)) {
    wrapped[name] = { ...spec, redeem: async (payload, ticket) => { redeems.push(payload); return spec.redeem(payload, ticket); } };
  }
  const actions = defineActions(wrapped, { groups, sets });
  const gate = createTicketGate({
    store: createMemoryStore(),
    actions,
    hooks: options.hooks,
    audit: options.audit ?? audit,
    ttlMs: options.ttlMs ?? 60_000,
    recentVerificationMs: options.recentMs ?? 0,
    now: () => clock,
    randomId: (() => { let n = 0; return () => `ticket-${++n}`; })(),
  });
  return { gate, advance: ms => { clock += ms; }, audit, redeems };
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof TicketError, `expected TicketError, got ${String(error)}`);
    return error.code;
  }
  throw new assert.AssertionError({ message: 'expected a TicketError' });
}

test('a plain kind requirement blocks redeem until satisfied', async () => {
  const { gate } = harness({ 'document.delete': { requirements: ['captcha'], requireTarget: true, redeem: async () => 'deleted' } });
  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice', targetId: 'doc-1' });
  assert.deepEqual(issued.pending, [{ anyOf: ['captcha'] }]);

  const blocked = await gate.redeem({ ticketId: issued.ticketId, actorId: 'alice', targetId: 'doc-1' })
    .catch(error => error);
  assert.ok(blocked instanceof TicketError);
  assert.equal(blocked.code, 'verification_pending');
  assert.deepEqual(blocked.pending, [{ anyOf: ['captcha'] }]);

  const satisfied = await gate.satisfy(issued.ticketId, 'captcha');
  assert.equal(satisfied.ok, true);
  assert.equal(await gate.redeem({ ticketId: issued.ticketId, actorId: 'alice', targetId: 'doc-1' }), 'deleted');
});

test('an action without requirements redeems immediately', async () => {
  const { gate } = harness({ 'ping.run': { redeem: async () => 'pong' } });
  const issued = await gate.issue({ action: 'ping.run', actorId: 'alice' });
  assert.deepEqual(issued.pending, []);
  assert.equal(await gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' }), 'pong');
});

test('a ticket is single use', async () => {
  const { gate } = harness({ 'ping.run': { redeem: async () => 'pong' } });
  const issued = await gate.issue({ action: 'ping.run', actorId: 'alice' });
  await gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' });
  assert.equal(await codeOf(() => gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' })), 'ticket_consumed');
});

test('expiry is enforced on satisfy and redeem, and sweep removes the row', async () => {
  const { gate, advance } = harness({ 'ping.run': { redeem: async () => 'pong' } }, { ttlMs: 1_000 });
  const issued = await gate.issue({ action: 'ping.run', actorId: 'alice' });
  advance(1_001);
  const late = await gate.satisfy(issued.ticketId, 'captcha');
  assert.equal(late.ok, false);
  assert.equal(late.ok === false && late.code, 'ticket_expired');
  assert.equal(await codeOf(() => gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' })), 'ticket_expired');
  assert.equal(await gate.sweep(), 1);
  assert.equal(await codeOf(() => gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' })), 'ticket_missing');
});

test('tickets are bound to their actor', async () => {
  const { gate } = harness({ 'ping.run': { redeem: async () => 'pong' } });
  const issued = await gate.issue({ action: 'ping.run', actorId: 'alice' });
  assert.equal(await codeOf(() => gate.progress(issued.ticketId, 'mallory')), 'ticket_actor_mismatch');
  assert.equal(await codeOf(() => gate.redeem({ ticketId: issued.ticketId, actorId: 'mallory' })), 'ticket_actor_mismatch');
});

test('target binding rejects a ticket aimed at another object', async () => {
  const { gate } = harness({ 'document.delete': { requireTarget: true, redeem: async () => 'deleted' } });
  const issued = await gate.issue({ action: 'document.delete', actorId: 'admin', targetId: 'doc-1' });
  assert.equal(
    await codeOf(() => gate.redeem({ ticketId: issued.ticketId, actorId: 'admin', targetId: 'doc-2' })),
    'ticket_target_mismatch',
  );
  assert.equal(await gate.redeem({ ticketId: issued.ticketId, actorId: 'admin', targetId: 'doc-1' }), 'deleted');
});

test('an action that requires a target cannot be issued without one', async () => {
  const { gate } = harness({ 'document.delete': { requireTarget: true, redeem: async () => 'x' } });
  assert.equal(await codeOf(() => gate.issue({ action: 'document.delete', actorId: 'admin' })), 'unknown_action');
});

test('verifications that were not declared are rejected as data, not thrown', async () => {
  const { gate } = harness({ 'document.delete': { requirements: ['captcha'], redeem: async () => 'x' } });
  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice' });
  const result = await gate.satisfy(issued.ticketId, 'email');
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, 'verification_not_required');
});

test('a group is satisfied by any one of its kinds', async () => {
  const { gate } = harness({ 'document.delete': { requirements: ['@strongConfirm'], redeem: async () => 'deleted' } });
  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice' });
  assert.deepEqual(issued.pending.map(group => group.anyOf), [['email', 'totp']]);
  assert.equal((await gate.satisfy(issued.ticketId, 'totp')).ok, true);
  assert.equal(await gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' }), 'deleted');
});

test('a named set expands into its groups', async () => {
  const { gate } = harness({ 'document.delete': { requirements: ['@destructive'], redeem: async () => 'deleted' } });
  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice' });
  assert.deepEqual(issued.required.map(group => group.anyOf), [['captcha'], ['email', 'totp']]);
});

test('the reuse window is absorbed at issue, and fresh groups opt out', async () => {
  const { gate } = harness(
    { 'document.delete': { requirements: ['@confirm', '@strongConfirm'], redeem: async () => 'deleted' } },
    { recentMs: 5 * 60_000 },
  );
  gate.rememberVerification({ actorId: 'alice', kind: 'captcha' });
  gate.rememberVerification({ actorId: 'alice', kind: 'email' });

  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice' });
  // `confirm` is absorbed; `strongConfirm` is fresh, so email must be redone in this ticket.
  assert.deepEqual(issued.pending.map(group => group.anyOf), [['email', 'totp']]);
  assert.equal(issued.required.length, 2);
});

test('a hook can deny reuse for the whole issue', async () => {
  const hook: ResolveHook = { name: 'risk', resolve: () => ({ reuse: 'deny' }) };
  const { gate } = harness(
    { 'document.delete': { requirements: ['captcha'], redeem: async () => 'deleted' } },
    { recentMs: 5 * 60_000, hooks: [hook] },
  );
  gate.rememberVerification({ actorId: 'alice', kind: 'captcha' });
  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice' });
  assert.deepEqual(issued.pending, [{ anyOf: ['captcha'] }]);
});

test('hooks may add requirements and shorten lifetime, never remove the floor', async () => {
  const hook: ResolveHook = {
    name: 'risk',
    resolve: () => ({ add: ['email'], ttlMs: 1_000, note: 'risk=4' }),
  };
  const { gate, advance } = harness(
    { 'document.delete': { requirements: ['captcha'], redeem: async () => 'deleted' } },
    { hooks: [hook], ttlMs: 60_000 },
  );
  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice' });
  assert.deepEqual(issued.required.map(group => group.anyOf), [['captcha'], ['email']]);
  assert.equal(issued.requirementMeta, 'risk:risk=4');
  advance(1_001);
  assert.equal(await codeOf(() => gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' })), 'ticket_expired');
});

test('metadata is bound to the ticket and visible to the redeem handler', async () => {
  let seen: unknown;
  const { gate } = harness({
    'document.delete': { redeem: async (_payload, ticket) => { seen = ticket.metadata; return ticket.metadata.documentVersion; } },
  });
  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice', metadata: { documentVersion: '17' } });
  assert.equal(await gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' }), '17');
  assert.deepEqual(seen, { documentVersion: '17' });
});

test('invalid metadata is rejected at issue', async () => {
  const { gate } = harness({ 'ping.run': { redeem: async () => 'pong' } });
  assert.equal(
    await codeOf(() => gate.issue({ action: 'ping.run', actorId: 'alice', metadata: { n: 1 as unknown as string } })),
    'invalid_metadata',
  );
});

test('every hook is audited, including the ones that add nothing', async () => {
  const quiet: ResolveHook = { name: 'quiet', resolve: () => undefined };
  const loud: ResolveHook = { name: 'loud', resolve: () => ({ add: ['email'] }) };
  const { gate, audit } = harness(
    { 'document.delete': { requirements: ['captcha'], redeem: async () => 'deleted' } },
    { hooks: [quiet, loud] },
  );
  const issued = await gate.issue({ action: 'document.delete', actorId: 'alice' });
  const entries = audit.entries(issued.ticketId);
  assert.deepEqual(entries.map(entry => [entry.hook, entry.outcome]), [['quiet', 'skipped'], ['loud', 'applied']]);
  assert.deepEqual(entries[1]?.added.map(group => group.anyOf), [['email']]);
  assert.equal(gate.explain(issued.ticketId).length, 2);
});

test('an audit failure denies the issue by default', async () => {
  const broken: AuditSink = { async append() { throw new Error('disk full'); } };
  const { gate } = harness(
    { 'ping.run': { redeem: async () => 'pong' } },
    { audit: broken, hooks: [{ name: 'risk', resolve: () => ({ add: ['email'] }) }] },
  );
  assert.equal(await codeOf(() => gate.issue({ action: 'ping.run', actorId: 'alice' })), 'policy_failed');
});

test('a failing hook denies by default and can opt into continue', async () => {
  const failing: ResolveHook = { name: 'risk', resolve: () => { throw new Error('risk service down'); } };
  const strict = harness({ 'ping.run': { redeem: async () => 'pong' } }, { hooks: [failing] });
  assert.equal(await codeOf(() => strict.gate.issue({ action: 'ping.run', actorId: 'alice' })), 'policy_failed');

  const lenient = harness(
    { 'ping.run': { redeem: async () => 'pong' } },
    { hooks: [{ ...failing, onError: 'continue' }] },
  );
  const issued = await lenient.gate.issue({ action: 'ping.run', actorId: 'alice' });
  assert.equal(await lenient.gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' }), 'pong');
});

test('a business failure revokes the ticket and surfaces the error', async () => {
  const { gate } = harness({ 'ping.run': { redeem: async () => { throw new Error('database down'); } } });
  const issued = await gate.issue({ action: 'ping.run', actorId: 'alice' });
  await assert.rejects(() => gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' }), /database down/);
  assert.equal(await codeOf(() => gate.redeem({ ticketId: issued.ticketId, actorId: 'alice' })), 'ticket_consumed');
});

test('an unknown action never issues', async () => {
  const { gate } = harness({});
  assert.equal(await codeOf(() => gate.issue({ action: 'nope', actorId: 'alice' })), 'unknown_action');
});
