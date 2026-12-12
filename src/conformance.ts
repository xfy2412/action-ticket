/*
 * Contract tests for a TicketStore. An adapter is only "done" when it passes these; the point is
 * that a hand-written store cannot silently implement consume() as read-then-write.
 *
 * The kit is intentionally readable: each assertion names the invariant it protects.
 */
import assert from 'node:assert/strict';

import type { Ticket, TicketStore } from './types.ts';

export interface StoreContractOptions {
  /** Starting clock; the kit advances it to exercise expiry. */
  now?: number;
  /** Prefix for generated ticket ids, so the kit can share a store with anything else. */
  idPrefix?: string;
}

const BASE_TIME = 1_000_000;
const MINUTE = 60_000;

function baseTicket(id: string, overrides: Partial<Ticket> = {}): Ticket {
  return {
    id,
    action: 'contract.action',
    actorId: 'actor-a',
    targetId: null,
    required: [{ anyOf: ['captcha'] }],
    metadata: {},
    status: 'active',
    createdAt: BASE_TIME,
    expiresAt: BASE_TIME + MINUTE,
    completed: [],
    ...overrides,
  };
}

function completionOf(ticket: Ticket, kind: string) {
  return ticket.completed.find(entry => entry.kind === kind);
}

/**
 * Runs every store invariant. Throws on the first failure with the invariant's name.
 * Pass a factory (not an instance) so the kit can also check that `insert` rejects duplicates.
 */
export async function assertStoreContract(
  factory: () => TicketStore | Promise<TicketStore>,
  options: StoreContractOptions = {},
): Promise<void> {
  const store = await factory();
  const prefix = options.idPrefix ?? 'contract-';
  let clock = options.now ?? BASE_TIME;
  let seq = 0;
  const id = () => `${prefix}${++seq}`;
  const at = () => clock;

  // --- identity -------------------------------------------------------------------------
  const first = baseTicket(id());
  await store.insert(first);
  const read = await store.get(first.id);
  assert.ok(read, 'get: an inserted ticket must be readable');
  assert.equal(read.id, first.id, 'get: id round-trips');
  assert.equal(read.action, first.action, 'get: action round-trips');
  assert.equal(read.actorId, first.actorId, 'get: actor round-trips');
  assert.deepEqual(read.required, first.required, 'get: requirement snapshot round-trips');
  assert.deepEqual(read.metadata, first.metadata, 'get: metadata round-trips');
  assert.equal(read.status, 'active', 'get: a fresh ticket is active');

  // A store that accepts a duplicate id would let one insert overwrite another ticket.
  await assert.rejects(
    () => store.insert(baseTicket(first.id)),
    /.*/,
    'insert: a duplicate id must be rejected',
  );

  // --- consume is compare-and-set --------------------------------------------------------
  assert.equal(await store.consume(first.id, 'actor-b', at()), false, 'consume: another actor must be refused');
  assert.equal(await store.consume(first.id, 'actor-a', at()), true, 'consume: the owner consumes once');
  assert.equal(await store.consume(first.id, 'actor-a', at()), false, 'consume: a consumed ticket cannot be consumed again');

  const expired = baseTicket(id(), { expiresAt: at() - 1 });
  await store.insert(expired);
  assert.equal(await store.consume(expired.id, 'actor-a', at()), false, 'consume: an expired ticket must be refused');
  assert.equal(await store.satisfy(expired.id, 'captcha', at(), 'satisfy'), false, 'satisfy: an expired ticket must be refused');

  // --- satisfy is idempotent and refuses dead tickets ------------------------------------
  const serviced = baseTicket(id());
  await store.insert(serviced);
  assert.equal(await store.satisfy(serviced.id, 'captcha', at(), 'satisfy'), true, 'satisfy: an active ticket accepts a proof');
  assert.equal(await store.satisfy(serviced.id, 'captcha', at(), 'satisfy'), true, 'satisfy: repeating a proof is idempotent');
  const afterSatisfy = await store.get(serviced.id);
  assert.ok(afterSatisfy, 'satisfy: the ticket still exists');
  assert.equal(afterSatisfy.completed.length, 1, 'satisfy: repeating a proof must not duplicate rows');
  assert.equal(completionOf(afterSatisfy, 'captcha')?.source, 'satisfy', 'satisfy: the recorded source is satisfy');

  const reus = baseTicket(id());
  await store.insert(reus);
  const reusedAt = at() - 5_000;
  assert.equal(await store.satisfy(reus.id, 'email', reusedAt, 'reuse'), true, 'satisfy: a reuse row may be recorded');
  assert.equal(await store.satisfy(reus.id, 'email', at(), 'satisfy'), true, 'satisfy: an in-ticket proof upgrades a reuse row');
  const upgraded = await store.get(reus.id);
  assert.ok(upgraded, 'satisfy: the ticket still exists');
  assert.equal(completionOf(upgraded, 'email')?.source, 'satisfy', 'satisfy: reuse upgrades to satisfy');
  assert.equal(completionOf(upgraded, 'email')?.at, reusedAt, 'satisfy: upgrading keeps the original timestamp');

  const revoked = baseTicket(id());
  await store.insert(revoked);
  await store.revoke(revoked.id, at());
  assert.equal(await store.satisfy(revoked.id, 'captcha', at(), 'satisfy'), false, 'satisfy: a revoked ticket must be refused');

  // --- cleanup ---------------------------------------------------------------------------
  const dead = baseTicket(id(), { expiresAt: at() - 1 });
  const alive = baseTicket(id(), { expiresAt: at() + 2 * MINUTE });
  await store.insert(dead);
  await store.insert(alive);
  clock += MINUTE;
  const before = { dead: await store.get(dead.id), alive: await store.get(alive.id) };
  assert.ok(before.dead, 'deleteExpired: the expired ticket exists before the sweep');
  const removed = await store.deleteExpired(at());
  assert.ok(removed >= 1, 'deleteExpired: reports how many rows it removed');
  assert.equal(await store.get(dead.id), null, 'deleteExpired: expired tickets are gone');
  assert.ok(await store.get(alive.id), 'deleteExpired: unexpired tickets survive');
}
