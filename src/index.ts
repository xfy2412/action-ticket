export { createTicketGate, DEFAULT_TTL_MS, METADATA_LIMITS } from './gate.ts';
export type { GateOptions } from './gate.ts';
export { createMemoryAudit, createMemoryStore } from './memory.ts';
export type { MemoryAudit } from './memory.ts';
export { defineActions, defineRequirementSets, defineVerificationGroups, createRequirementResolver } from './registry.ts';
export type { ActionRegistry, ActionSpec, GroupDefinition, GroupTable, NormalizedAction, RequirementResolver, SetDefinition } from './registry.ts';
export { TicketError } from './types.ts';
export type {
  AuditSink,
  Completion,
  CompletionSource,
  Escalation,
  EscalationEntry,
  GroupProgress,
  Hook,
  IssueContext,
  IssueInput,
  IssuedTicket,
  ObserveHook,
  PlanSnapshot,
  RedeemInput,
  Requirement,
  RequirementGroup,
  ResolveHook,
  SatisfyResult,
  Ticket,
  TicketErrorCode,
  TicketGate,
  TicketProgress,
  TicketStatus,
  TicketStore,
  VerificationKind,
} from './types.ts';
