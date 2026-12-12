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

**0.0.1.** Core implemented: registries, resolve/observe hooks, escalation audit, reuse window,
metadata, compare-and-set redemption, an in-memory store, a store contract kit and a runnable
demo. A SQL adapter is specified but not implemented. The design notes remain the authority for
behaviour.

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

## Try it

```bash
pnpm install
pnpm test        # behaviour and contract tests, run on the TypeScript sources
pnpm demo        # http://127.0.0.1:8787
```

The demo is a single file with no build step: the risk slider changes the requirement set, the
reuse window shows up in the pending list, and every issue reveals its resolution trace.

Development runs TypeScript directly, so Node >= 22.18 is required here (the published build
targets Node >= 20).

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

An in-memory adapter ships for tests and demos. A SQL adapter (executor + dialect, no driver
dependency) is specified in [docs/storage.md](docs/storage.md) and not yet implemented. Any store
can be checked against the contract:

```ts
import { createMemoryStore } from 'action-ticket/memory';
import { assertStoreContract } from 'action-ticket/conformance';

await assertStoreContract(() => createMemoryStore());
```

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
