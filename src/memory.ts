/*
 * In-memory adapters. The store exists so tests and demos need no database; it still honours the
 * contract that matters: consume() is a compare-and-set with no await between read and write.
 */
import type { AuditSink, Completion, EscalationEntry, RequirementGroup, Ticket, TicketStore } from './types.ts';

/** The store needs mutable copies; the public Ticket type keeps its arrays readonly. */
interface MutableTicket extends Omit<Ticket, 'required' | 'completed' | 'metadata'> {
  required: RequirementGroup[];
  completed: Completion[];
  metadata: Record<string, string>;
}

function clone(ticket: Ticket): MutableTicket {
  return {
    ...ticket,
    required: ticket.required.map(group => ({ ...group, anyOf: [...group.anyOf] })),
    completed: ticket.completed.map(entry => ({ ...entry })),
    metadata: { ...ticket.metadata },
  };
}

export function createMemoryStore(): TicketStore {
  const rows = new Map<string, MutableTicket>();

  return {
    async insert(ticket) {
      if (rows.has(ticket.id)) throw new Error('ticket id already exists');
      rows.set(ticket.id, clone(ticket));
    },

    async get(id) {
      const row = rows.get(id);
      return row ? clone(row) : null;
    },

    async consume(id, actorId, now) {
      // No awaits: read-check-write is atomic in this process, like one conditional UPDATE.
      const row = rows.get(id);
      if (!row || row.status !== 'active' || row.actorId !== actorId || row.expiresAt <= now) return false;
      row.status = 'consumed';
      return true;
    },

    async revoke(id) {
      const row = rows.get(id);
      if (row && row.status === 'active') row.status = 'revoked';
    },

    async satisfy(id, kind, now, source) {
      const row = rows.get(id);
      if (!row || row.status !== 'active' || row.expiresAt <= now) return false;
      const existing = row.completed.find(entry => entry.kind === kind);
      if (!existing) {
        row.completed.push({ kind, at: now, source } satisfies Completion);
        return true;
      }
      // Stronger evidence upgrades weaker evidence; the original timestamp is kept.
      if (source === 'satisfy' && existing.source === 'reuse') existing.source = 'satisfy';
      return true;
    },

    async deleteExpired(now) {
      let removed = 0;
      for (const [id, row] of rows) {
        if (row.expiresAt <= now) { rows.delete(id); removed++; }
      }
      return removed;
    },
  };
}

export interface MemoryAudit extends AuditSink {
  entries(ticketId?: string): EscalationEntry[];
}

/** Ring buffer: keeps the last `limit` entries and forgets older ones. */
export function createMemoryAudit(limit = 1000): MemoryAudit {
  const entries: EscalationEntry[] = [];
  return {
    async append(entry) {
      entries.push(entry);
      if (entries.length > limit) entries.splice(0, entries.length - limit);
    },
    entries(ticketId) {
      const all = ticketId ? entries.filter(entry => entry.ticketId === ticketId) : entries;
      return all.map(entry => ({ ...entry, added: entry.added.map(group => ({ ...group, anyOf: [...group.anyOf] })) }));
    },
  };
}
