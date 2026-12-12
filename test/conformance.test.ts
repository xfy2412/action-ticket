/*
 * The contract kit has to be able to fail. These cases prove it rejects stores that break the
 * invariants it claims to protect, not merely that the in-memory adapter passes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { assertStoreContract } from '../src/conformance.ts';
import { createMemoryStore } from '../src/memory.ts';
import type { TicketStore } from '../src/types.ts';

test('the in-memory store satisfies the ticket store contract', async () => {
  await assertStoreContract(() => createMemoryStore());
});

test('the kit rejects a consume that ignores actor and status', async () => {
  const base = createMemoryStore();
  const broken: TicketStore = { ...base, async consume() { return true; } };
  await assert.rejects(
    () => assertStoreContract(() => broken),
    /consume: another actor must be refused/,
  );
});

test('the kit rejects a store that accepts duplicate ids', async () => {
  const base = createMemoryStore();
  const broken: TicketStore = {
    ...base,
    async insert(ticket) {
      if (!await base.get(ticket.id)) await base.insert(ticket);
    },
  };
  await assert.rejects(
    () => assertStoreContract(() => broken),
    /insert: a duplicate id must be rejected/,
  );
});

test('the kit rejects a store that loses the reuse-to-satisfy upgrade', async () => {
  const base = createMemoryStore();
  const broken: TicketStore = {
    ...base,
    async satisfy(id, kind, now, source) {
      const ticket = await base.get(id);
      if (ticket?.completed.some(entry => entry.kind === kind)) return true;
      return base.satisfy(id, kind, now, source);
    },
  };
  await assert.rejects(
    () => assertStoreContract(() => broken),
    /satisfy: reuse upgrades to satisfy/,
  );
});
