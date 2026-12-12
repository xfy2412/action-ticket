# action-ticket

One-shot intent credentials with progressive verification.

Some operations cannot be authorized by a single request. A CAPTCHA, an email confirmation, or an
approval from another device arrive minutes apart, while the user is somewhere else. This library
turns "may **this one action**, on **this one object**, run **right now**?" into a server-side
object, and enforces the answer exactly once.

```text
issue    -> what does this action on this target require, right now?
progress -> what is done, what is still missing?
satisfy  -> record one completed verification (server side only)
redeem   -> run the action exactly once, when every prerequisite is met
```

Actors, targets, contexts and metadata are opaque values supplied by you. Nothing here assumes
accounts, sessions, HTTP or a particular database.

## Status

**0.0.1 — design first.** The API and the storage contract are settled; the implementation is in
progress. See [the design notes](docs/design.md).

## Quick start

```ts
import { createTicketGate, defineActions } from 'action-ticket';
import { createMemoryStore } from 'action-ticket/memory';

const actions = defineActions({
  'document.delete': {
    requirements: ['captcha'],
    requireTarget: true,
    redeem: async (payload, ticket) => store.deleteDocument(ticket.targetId),
  },
});

const gate = createTicketGate({ store: createMemoryStore(), actions });

const ticket = await gate.issue({
  action: 'document.delete',
  actorId, targetId,
  context: { risk: 4 },                  // opaque to the gate
  metadata: { documentVersion: '17' },   // bound to the ticket, read-only afterwards
});

const result = await gate.satisfy(ticket.ticketId, 'captcha');
if (!result.ok) return respondToDeadTicket(result);

await gate.redeem({ ticketId: ticket.ticketId, actorId, targetId, payload });
// throws TicketError (`verification_pending` carries the missing groups) if the snapshot is unmet
```

## The five ideas

1. **An action declares a floor; hooks decide what this issue needs on top.** Add-only,
   shorten-only, fail closed.
2. **Requirements are AND of OR groups.** A bare string is a verification kind; `@name` references a
   named group or set — the prefix is what keeps the two unambiguous.
3. **Resolve once, then snapshot.** Editing the registry, or a risk score changing later, never
   moves the bar for a ticket that already exists.
4. **Redemption is compare-and-set.** The ticket dies before the business code runs, so a crash
   cannot be retried with the same credential.
5. **Metadata lives on the ticket.** Written with it, immutable afterwards, deleted with it.

The reasoning behind each invariant, the hook protocol and every error code:
[docs/design.md](docs/design.md).

## Why not …

| Approach | What it gives | What it cannot do |
| --- | --- | --- |
| Signed one-time token | one-shot, expiring, no server state | collect prerequisites one at a time |
| Sudo / recent-auth window | reuse a recent verification | express which prerequisites an action needs |
| Step-up authentication ([RFC 9470](https://www.rfc-editor.org/rfc/rfc9470.html)) | how to ask for stronger auth | scope the decision to one operation |
| ACL libraries (CASL, Cerbos, …) | who may do what, statically | nothing about *when* the prerequisites are met |

## Storage

The core takes one small interface and knows nothing about your database. Two subpaths ship
alongside it:

```ts
import { createSqlStore } from 'action-ticket/sql';          // executor + dialect, no driver dep
import { assertStoreContract } from 'action-ticket/conformance'; // test any adapter
```

Schema, statements and adapter guidance: [docs/storage.md](docs/storage.md).

## Transport

Not part of the library. The four operations map to whatever you already run — HTTP, gRPC, a CLI,
a queue. The only rule that survives the choice is ordering: satisfy before redeem, and never
accept a proof from the client.

## Non-goals

- Deciding what risk means. You supply the context and the hooks.
- Being an identity provider, a session store, or a CAPTCHA implementation.
- Payload validation. Actions receive `unknown`; validate with your own schema.
- General-purpose storage. Ticket metadata is bounded by design.

## Documentation

- [docs/flow.md](docs/flow.md) — call order, failure points and state transitions (Chinese).
- [docs/design.md](docs/design.md) — why each invariant exists (Chinese).
- [docs/storage.md](docs/storage.md) — reference schema, statements, adapters.
