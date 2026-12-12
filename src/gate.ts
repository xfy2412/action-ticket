/*
 * The gate: resolve requirements, snapshot them, record verifications, redeem once.
 *
 * Invariants enforced here (see docs/design.md):
 *   - requirements are resolved at issue and never re-resolved at redeem;
 *   - hooks may only add kinds, shorten the lifetime and deny reuse;
 *   - only this module writes satisfactions, and only through the store's conditional write;
 *   - the ticket is consumed before the business action runs.
 */
import { createMemoryAudit } from './memory.ts';
import { dedupeGroups, type ActionRegistry } from './registry.ts';
import {
  TicketError,
  type AuditSink,
  type Completion,
  type Escalation,
  type EscalationEntry,
  type GroupProgress,
  type Hook,
  type IssueContext,
  type IssuedTicket,
  type ObserveHook,
  type RedeemInput,
  type RequirementGroup,
  type ResolveHook,
  type SatisfyResult,
  type Ticket,
  type TicketGate,
  type TicketProgress,
  type TicketStore,
} from './types.ts';

export const DEFAULT_TTL_MS = 10 * 60 * 1000;
export const METADATA_LIMITS = { bytes: 2048, keys: 32, valueChars: 512, keyChars: 64 } as const;

export interface GateOptions {
  store: TicketStore;
  actions: ActionRegistry;
  hooks?: readonly Hook[];
  /** Defaults to an in-memory ring buffer; production deployments should pass a durable sink. */
  audit?: AuditSink;
  auditFailureMode?: 'deny' | 'continue';
  ttlMs?: number;
  now?: () => number;
  randomId?: () => string;
  recentVerificationMs?: number;
  onWarning?: (message: string) => void;
}

interface Plan {
  groups: RequirementGroup[];
  ttlMs: number;
  reuse: 'allow' | 'deny';
  meta: string[];
  metadata: Record<string, string>;
}

const WARNED = new WeakSet<object>();

function isResolveHook(hook: Hook): hook is ResolveHook {
  return typeof (hook as ResolveHook).resolve === 'function';
}

export function createTicketGate(options: GateOptions): TicketGate {
  const { store, actions } = options;
  const now = options.now ?? (() => Date.now());
  const randomId = options.randomId ?? (() => globalThis.crypto.randomUUID());
  const defaultTtl = options.ttlMs ?? DEFAULT_TTL_MS;
  const windowMs = options.recentVerificationMs ?? 0;
  const auditMode = options.auditFailureMode ?? 'deny';
  const warn = options.onWarning ?? ((message: string) => console.warn(message));

  let audit = options.audit;
  if (!audit) {
    audit = createMemoryAudit();
    // The default is safe but not durable; say so once per gate instead of silently degrading.
    if (!WARNED.has(options)) {
      WARNED.add(options);
      warn('[action-ticket] no audit sink configured; escalations are kept in memory only');
    }
  }
  const sink: AuditSink = audit;

  const hooks = [...(options.hooks ?? [])];
  for (const hook of hooks) {
    if (!isResolveHook(hook) && typeof (hook as ObserveHook).observe !== 'function') {
      throw new Error(`hook ${(hook as { name: string }).name}: expected resolve() or observe()`);
    }
  }
  const resolveHooks = hooks.filter(isResolveHook);
  const observeHooks = hooks.filter((hook): hook is ObserveHook => typeof (hook as ObserveHook).observe === 'function');

  const recent = new Map<string, number>();
  const traces = new Map<string, EscalationEntry[]>();

  function remember(actorId: string, kind: string, at: number): void {
    if (windowMs <= 0) return;
    recent.set(actorId + '\u0000' + kind, at + windowMs);
  }

  function isRecent(actorId: string, kind: string, at: number): boolean {
    if (windowMs <= 0) return false;
    const until = recent.get(actorId + '\u0000' + kind);
    if (until === undefined) return false;
    if (until <= at) { recent.delete(actorId + '\u0000' + kind); return false; }
    return true;
  }

  async function observe(event: Parameters<ObserveHook['observe']>[0], ticket: Ticket): Promise<void> {
    for (const hook of observeHooks) {
      try { await hook.observe(event, ticket); }
      catch { /* Observers never decide anything; a broken one must not break the flow. */ }
    }
  }

  function recordTrace(entry: EscalationEntry): void {
    const list = traces.get(entry.ticketId) ?? [];
    list.push(entry);
    traces.set(entry.ticketId, list);
    if (traces.size > 500) {
      const oldest = traces.keys().next().value;
      if (oldest !== undefined) traces.delete(oldest);
    }
  }

  async function appendAudit(entry: EscalationEntry): Promise<void> {
    recordTrace(entry);
    try {
      await sink.append(entry);
    } catch (error) {
      if (auditMode === 'deny') {
        throw new TicketError('policy_failed', [], `audit sink rejected ${entry.hook}: ${(error as Error).message}`);
      }
    }
  }

  async function runHook(
    ticketId: string,
    action: string,
    actorId: string,
    hook: { name: string; onError?: 'deny' | 'continue' },
    at: number,
    plan: Plan,
    run: () => Escalation | void | Promise<Escalation | void>,
  ): Promise<void> {
    const ttlBefore = plan.ttlMs;
    const entry: EscalationEntry = {
      ticketId, action, actorId, hook: hook.name, at,
      outcome: 'skipped', added: [], ttlBefore, ttlAfter: ttlBefore, reuseDenied: false,
    };
    let contribution: Escalation | void;
    try {
      contribution = await run();
    } catch (error) {
      entry.outcome = 'error';
      entry.error = (error as Error).message;
      await appendAudit(entry);
      if ((hook.onError ?? 'deny') === 'deny') {
        throw new TicketError('policy_failed', [], `hook ${hook.name} failed: ${(error as Error).message}`);
      }
      return;
    }
    if (contribution) {
      const added = dedupeGroups((contribution.add ?? []).flatMap(requirement => actions.resolve(requirement)));
      for (const group of added) plan.groups.push(group);
      if (contribution.ttlMs !== undefined) {
        if (!Number.isSafeInteger(contribution.ttlMs) || contribution.ttlMs <= 0) {
          throw new TicketError('policy_failed', [], `hook ${hook.name} contributed an invalid ttlMs`);
        }
        plan.ttlMs = Math.min(plan.ttlMs, contribution.ttlMs);
      }
      if (contribution.reuse === 'deny') plan.reuse = 'deny';
      if (contribution.note) plan.meta.push(`${hook.name}:${contribution.note}`);
      if (contribution.metadata) Object.assign(plan.metadata, contribution.metadata);
      const changed = added.length > 0 || plan.ttlMs !== ttlBefore
        || Boolean(contribution.reuse === 'deny') || Boolean(contribution.note) || Boolean(contribution.metadata);
      entry.outcome = changed ? 'applied' : 'skipped';
      entry.added = added;
      entry.ttlAfter = plan.ttlMs;
      entry.reuseDenied = contribution.reuse === 'deny';
      if (contribution.note) entry.note = contribution.note;
    }
    await appendAudit(entry);
  }

  function groupProgress(groups: readonly RequirementGroup[], completed: readonly Completion[]): GroupProgress[] {
    return groups.map(group => {
      const hits = group.anyOf
        .map(kind => completed.find(entry => entry.kind === kind))
        .filter((entry): entry is Completion => Boolean(entry));
      // In-ticket evidence wins over window reuse when both are present.
      const hit = hits.find(entry => entry.source === 'satisfy') ?? hits[0];
      return {
        anyOf: [...group.anyOf],
        ...(group.name ? { name: group.name } : {}),
        ...(group.fresh ? { fresh: true } : {}),
        satisfiedBy: hit ? hit.kind : null,
        reused: hit ? hit.source === 'reuse' : false,
      };
    });
  }

  function pendingOf(groups: readonly RequirementGroup[], completed: readonly Completion[]): RequirementGroup[] {
    return groupProgress(groups, completed)
      .filter(progress => progress.satisfiedBy === null)
      .map(progress => ({
        anyOf: [...progress.anyOf],
        ...(progress.name ? { name: progress.name } : {}),
        ...(progress.fresh ? { fresh: true } : {}),
      }));
  }

  function validateMetadata(input: unknown): Record<string, string> {
    if (input === undefined || input === null) return {};
    if (typeof input !== 'object' || Array.isArray(input)) {
      throw new TicketError('invalid_metadata', [], 'metadata must be a flat object of strings');
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (typeof value !== 'string') throw new TicketError('invalid_metadata', [], `metadata ${key}: value must be a string`);
      if (key.length === 0 || key.length > METADATA_LIMITS.keyChars) throw new TicketError('invalid_metadata', [], `metadata key length out of range: ${key}`);
      if (value.length > METADATA_LIMITS.valueChars) throw new TicketError('invalid_metadata', [], `metadata ${key}: value too long`);
      if (/[\u0000-\u001f\u007f]/.test(key) || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new TicketError('invalid_metadata', [], `metadata ${key}: control characters are not allowed`);
      }
      out[key] = value;
    }
    if (Object.keys(out).length > METADATA_LIMITS.keys) throw new TicketError('invalid_metadata', [], 'too many metadata keys');
    if (new TextEncoder().encode(JSON.stringify(out)).length > METADATA_LIMITS.bytes) {
      throw new TicketError('invalid_metadata', [], 'metadata exceeds its byte budget');
    }
    return out;
  }

  async function issue(input: Parameters<TicketGate['issue']>[0]): Promise<IssuedTicket> {
    const spec = actions.get(input.action);
    if (!spec) throw new TicketError('unknown_action', [], `unknown action: ${input.action}`);
    const at = now();
    const targetId = input.targetId ?? null;
    if (spec.requireTarget && targetId === null) {
      throw new TicketError('unknown_action', [], `action ${input.action} requires a target`);
    }
    const ticketId = randomId();
    const plan: Plan = {
      groups: [...spec.requirements],
      ttlMs: spec.ttlMs ?? defaultTtl,
      reuse: 'allow',
      meta: [],
      metadata: validateMetadata(input.metadata),
    };
    const context: IssueContext = { action: input.action, actorId: input.actorId, targetId, context: input.context, now: at };

    if (spec.escalate) {
      const escalate = spec.escalate;
      await runHook(ticketId, input.action, input.actorId, { name: 'escalate' }, at, plan, () => escalate(context));
    }
    for (const hook of resolveHooks) {
      await runHook(ticketId, input.action, input.actorId, hook, at, plan, () => hook.resolve(context, {
        groups: [...plan.groups], ttlMs: plan.ttlMs, reuse: plan.reuse, meta: [...plan.meta],
      }));
    }

    // The action's own requirements are re-applied last: no hook can lower the floor.
    const required = dedupeGroups([...spec.requirements, ...plan.groups]);
    const metadata = validateMetadata(plan.metadata);
    const ticket: Ticket = {
      id: ticketId,
      action: input.action,
      actorId: input.actorId,
      targetId,
      required,
      ...(plan.meta.length ? { requirementMeta: plan.meta.join(';').slice(0, 200) } : {}),
      metadata,
      status: 'active',
      createdAt: at,
      expiresAt: at + plan.ttlMs,
      completed: [],
    };
    await store.insert(ticket);

    if (windowMs > 0 && plan.reuse === 'allow') {
      const absorbed = new Set<string>();
      for (const group of required) {
        if (group.fresh) continue;
        for (const kind of group.anyOf) {
          if (isRecent(input.actorId, kind, at)) absorbed.add(kind);
        }
      }
      for (const kind of absorbed) await store.satisfy(ticketId, kind, at, 'reuse');
    }

    const stored = await store.get(ticketId) ?? ticket;
    await store.deleteExpired(at).catch(() => 0);
    await observe('issued', stored);
    const groups = groupProgress(stored.required, stored.completed);
    return {
      ticketId,
      action: stored.action,
      required: stored.required,
      pending: groups.filter(progress => progress.satisfiedBy === null)
        .map(progress => ({ anyOf: [...progress.anyOf], ...(progress.name ? { name: progress.name } : {}), ...(progress.fresh ? { fresh: true } : {}) })),
      expiresAt: stored.expiresAt,
      ...(stored.requirementMeta ? { requirementMeta: stored.requirementMeta } : {}),
    };
  }

  async function load(ticketId: string): Promise<Ticket> {
    const ticket = await store.get(ticketId);
    if (!ticket) throw new TicketError('ticket_missing', [], `unknown ticket: ${ticketId}`);
    return ticket;
  }

  return {
    issue,

    async progress(ticketId, actorId) {
      const ticket = await load(ticketId);
      if (ticket.actorId !== actorId) throw new TicketError('ticket_actor_mismatch', [], 'ticket belongs to another actor');
      const groups = groupProgress(ticket.required, ticket.completed);
      return {
        ticketId: ticket.id,
        action: ticket.action,
        status: ticket.status,
        groups,
        pending: groups.filter(progress => progress.satisfiedBy === null)
          .map(progress => ({ anyOf: [...progress.anyOf], ...(progress.name ? { name: progress.name } : {}), ...(progress.fresh ? { fresh: true } : {}) })),
        expiresAt: ticket.expiresAt,
      } satisfies TicketProgress;
    },

    async satisfy(ticketId, kind): Promise<SatisfyResult> {
      const ticket = await store.get(ticketId);
      if (!ticket) return { ok: false, code: 'ticket_missing', message: `unknown ticket: ${ticketId}` };
      if (ticket.status !== 'active') return { ok: false, code: 'ticket_consumed', message: `ticket is ${ticket.status}` };
      const at = now();
      if (at >= ticket.expiresAt) return { ok: false, code: 'ticket_expired', message: 'ticket has expired' };
      if (!ticket.required.some(group => group.anyOf.includes(kind))) {
        return { ok: false, code: 'verification_not_required', message: `kind ${kind} was not required by this ticket` };
      }
      await store.satisfy(ticketId, kind, at, 'satisfy');
      remember(ticket.actorId, kind, at);
      const next = await store.get(ticketId) ?? ticket;
      await observe('satisfied', next);
      return { ok: true, ticket: next };
    },

    rememberVerification(input) {
      remember(input.actorId, input.kind, now());
    },

    async redeem(input: RedeemInput): Promise<unknown> {
      const ticket = await load(input.ticketId);
      const spec = actions.get(ticket.action);
      if (!spec) throw new TicketError('unknown_action', [], `unknown action: ${ticket.action}`);
      if (ticket.actorId !== input.actorId) throw new TicketError('ticket_actor_mismatch', [], 'ticket belongs to another actor');
      if (ticket.status !== 'active') throw new TicketError('ticket_consumed', [], `ticket is ${ticket.status}`);
      const at = now();
      if (at >= ticket.expiresAt) throw new TicketError('ticket_expired', [], 'ticket has expired');

      const pending = pendingOf(ticket.required, ticket.completed);
      if (pending.length) throw new TicketError('verification_pending', pending, 'prerequisites are not satisfied');
      if (spec.requireTarget && (input.targetId ?? null) !== ticket.targetId) {
        throw new TicketError('ticket_target_mismatch', [], 'ticket was issued for another target');
      }

      // The ticket dies before the business code runs: a crash cannot be retried with it.
      if (!await store.consume(ticket.id, input.actorId, at)) {
        throw new TicketError('ticket_consumed', [], 'ticket is no longer redeemable');
      }
      const consumed: Ticket = { ...ticket, status: 'consumed', completed: [...ticket.completed] };
      try {
        const result = await spec.redeem(input.payload, consumed);
        await observe('redeemed', consumed);
        return result;
      } catch (error) {
        if (spec.onError === 'revoke') {
          await store.revoke(ticket.id, at).catch(() => undefined);
          await observe('revoked', { ...consumed, status: 'revoked' });
        }
        throw error;
      }
    },

    async sweep() {
      return store.deleteExpired(now());
    },

    explain(ticketId) {
      return traces.get(ticketId) ?? [];
    },
  };
}
