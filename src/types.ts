/*
 * Public types. Everything an actor, target, kind name or metadata value carries is opaque to
 * the library: no assumption about identity, transport or database lives here.
 */

/** A verification kind, e.g. "captcha" / "email" / "approver". Names are caller-defined. */
export type VerificationKind = string;

/** `"@name"` references a registered group or set; any other string is a kind. */
export type Requirement = string | { anyOf: readonly VerificationKind[] };

export type CompletionSource = 'satisfy' | 'reuse';

export interface Completion {
  kind: VerificationKind;
  at: number;
  source: CompletionSource;
}

export type TicketStatus = 'active' | 'consumed' | 'revoked';

export interface Ticket {
  id: string;
  action: string;
  actorId: string;
  targetId: string | null;
  /** Snapshot of the resolved groups; later registry or policy changes never move it. */
  required: readonly RequirementGroup[];
  /** Human-readable summary of which policy added what. */
  requirementMeta?: string;
  /** Caller-bound context, immutable after issue. */
  metadata: Readonly<Record<string, string>>;
  status: TicketStatus;
  createdAt: number;
  expiresAt: number;
  completed: readonly Completion[];
}

export interface RequirementGroup {
  anyOf: readonly VerificationKind[];
  fresh?: boolean;
  name?: string;
}

export interface GroupProgress {
  anyOf: readonly VerificationKind[];
  name?: string;
  fresh?: boolean;
  satisfiedBy: VerificationKind | null;
  reused: boolean;
}

export interface TicketProgress {
  ticketId: string;
  action: string;
  status: TicketStatus;
  groups: readonly GroupProgress[];
  pending: readonly RequirementGroup[];
  expiresAt: number;
}

export interface IssuedTicket {
  ticketId: string;
  action: string;
  required: readonly RequirementGroup[];
  pending: readonly RequirementGroup[];
  expiresAt: number;
  requirementMeta?: string;
}

export type TicketErrorCode =
  | 'unknown_action'
  | 'policy_failed'
  | 'ticket_missing'
  | 'ticket_actor_mismatch'
  | 'ticket_target_mismatch'
  | 'ticket_expired'
  | 'ticket_consumed'
  | 'verification_pending'
  | 'verification_not_required'
  | 'invalid_metadata';

export class TicketError extends Error {
  readonly code: TicketErrorCode;
  readonly pending: readonly RequirementGroup[];

  constructor(code: TicketErrorCode, pending: readonly RequirementGroup[] = [], message: string = code) {
    super(message);
    this.name = 'TicketError';
    this.code = code;
    this.pending = pending;
  }
}

export type SatisfyResult =
  | { ok: true; ticket: Ticket }
  | { ok: false; code: 'ticket_missing' | 'ticket_consumed' | 'ticket_expired' | 'verification_not_required'; message: string };

/** What a resolve hook may contribute. Every field is optional and additive. */
export interface Escalation {
  add?: readonly Requirement[];
  ttlMs?: number;
  note?: string;
  reuse?: 'allow' | 'deny';
  metadata?: Readonly<Record<string, string>>;
}

export interface IssueContext {
  action: string;
  actorId: string;
  targetId: string | null;
  /** Caller-supplied and never interpreted by the library. */
  context?: unknown;
  now: number;
}

export interface PlanSnapshot {
  groups: readonly RequirementGroup[];
  ttlMs: number;
  reuse: 'allow' | 'deny';
  meta: readonly string[];
}

export interface ResolveHook {
  name: string;
  /** Defaults to 'deny': a failing policy hook must not silently weaken the issue. */
  onError?: 'deny' | 'continue';
  resolve(input: IssueContext, plan: PlanSnapshot): Escalation | void | Promise<Escalation | void>;
}

export interface ObserveHook {
  name: string;
  observe(event: 'issued' | 'satisfied' | 'redeemed' | 'revoked', ticket: Ticket): void | Promise<void>;
}

export type Hook = ResolveHook | ObserveHook;

export interface EscalationEntry {
  ticketId: string;
  action: string;
  actorId: string;
  hook: string;
  at: number;
  outcome: 'applied' | 'skipped' | 'error';
  added: readonly RequirementGroup[];
  ttlBefore: number;
  ttlAfter: number;
  reuseDenied: boolean;
  note?: string;
  error?: string;
}

export interface AuditSink {
  append(entry: EscalationEntry): Promise<void>;
}

export interface TicketStore {
  insert(ticket: Ticket): Promise<void>;
  get(id: string): Promise<Ticket | null>;
  /**
   * MUST be a single conditional write: succeed only when the ticket is active, unexpired and
   * owned by this actor. Read-then-write is not an acceptable implementation.
   */
  consume(id: string, actorId: string, now: number): Promise<boolean>;
  revoke(id: string, now: number): Promise<void>;
  /** Record one completion; `reuse` may later be upgraded to `satisfy`, never the reverse. */
  satisfy(id: string, kind: VerificationKind, now: number, source: CompletionSource): Promise<boolean>;
  deleteExpired(now: number): Promise<number>;
}

export interface RedeemInput {
  ticketId: string;
  actorId: string;
  targetId?: string | null;
  payload?: unknown;
}

export interface IssueInput {
  action: string;
  actorId: string;
  targetId?: string | null;
  context?: unknown;
  metadata?: Readonly<Record<string, string>>;
}

export interface TicketGate {
  issue(input: IssueInput): Promise<IssuedTicket>;
  progress(ticketId: string, actorId: string): Promise<TicketProgress>;
  satisfy(ticketId: string, kind: VerificationKind): Promise<SatisfyResult>;
  rememberVerification(input: { actorId: string; kind: VerificationKind }): void;
  redeem(input: RedeemInput): Promise<unknown>;
  sweep(): Promise<number>;
  /** Development aid: the resolution trace of one issue, in hook order. */
  explain(ticketId: string): readonly EscalationEntry[];
}
