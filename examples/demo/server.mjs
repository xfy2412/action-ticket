/*
 * Demo server: one action registry, one in-memory store, a tiny JSON API and a static page.
 * Everything runs on the library source directly, so the demo doubles as an integration check.
 *
 *   node examples/demo/server.mjs      ->  http://127.0.0.1:8787
 *
 * The "provider" is simulated: each kind has a fixed proof so the whole flow stays local.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createMemoryAudit,
  createMemoryStore,
  createTicketGate,
  defineActions,
  defineRequirementSets,
  defineVerificationGroups,
  TicketError,
} from '../../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const ACTOR = 'demo-user';
const PORT = Number(process.env.PORT ?? 8787);
const PROOFS = { captcha: '42', email: '123456', approver: 'approve' };

const groups = defineVerificationGroups({
  confirm: { anyOf: ['captcha'] },
  strongConfirm: { anyOf: ['email', 'approver'], fresh: true },
});
const sets = defineRequirementSets({ destructive: { groups: ['confirm', 'strongConfirm'] } }, groups);

const initialDocuments = () => new Map([
  ['doc-1', '季度报告'],
  ['doc-2', '预算表'],
  ['doc-3', '会议纪要'],
]);
let documents = initialDocuments();

const audit = createMemoryAudit(2000);

const actions = defineActions({
  'document.delete': {
    requirements: ['@confirm'],
    requireTarget: true,
    // Risk raises the bar and shortens the ticket; it can never lower the floor.
    escalate: context => {
      const risk = Number(context.context?.risk ?? 0);
      if (risk >= 5) return { reuse: 'deny', ttlMs: 60_000, note: `risk=${risk}` };
      if (risk >= 3) return { add: ['@strongConfirm'], note: `risk=${risk}` };
      return { note: `risk=${risk}` };
    },
    redeem: async (_payload, ticket) => {
      const name = documents.get(ticket.targetId ?? '');
      if (!name) throw new Error('document not found');
      documents.delete(ticket.targetId);
      return { deleted: ticket.targetId, name };
    },
  },
  'report.export': {
    requirements: [],
    redeem: async () => ({ exported: new Date().toISOString(), rows: 42 }),
  },
}, { groups, sets });

const gate = createTicketGate({
  store: createMemoryStore(),
  actions,
  audit,
  ttlMs: 10 * 60_000,
  recentVerificationMs: 2 * 60_000,
  hooks: [
    {
      name: 'riskFloor',
      resolve: context => {
        const risk = Number(context.context?.risk ?? 0);
        return risk >= 6 ? { ttlMs: 30_000, note: `risk=${risk}` } : undefined;
      },
    },
    {
      name: 'eventLog',
      observe: (event, ticket) => console.log(`[observe] ${event} ${ticket.id} ${ticket.action}`),
    },
  ],
});

const STATUS = {
  unknown_action: 500,
  policy_failed: 500,
  invalid_metadata: 400,
  ticket_missing: 404,
  ticket_actor_mismatch: 403,
  ticket_target_mismatch: 403,
  ticket_expired: 410,
  ticket_consumed: 409,
  verification_pending: 403,
  verification_not_required: 400,
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('payload too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function fail(res, error) {
  if (error instanceof TicketError) {
    send(res, STATUS[error.code] ?? 400, { code: error.code, pending: error.pending, message: error.message });
    return;
  }
  send(res, 500, { code: 'internal', message: error instanceof Error ? error.message : String(error) });
}

async function route(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    const html = await readFile(join(here, 'public', 'index.html'), 'utf8');
    send(res, 200, html, 'text/html; charset=utf-8');
    return;
  }

  if (req.method === 'GET' && path === '/api/state') {
    send(res, 200, {
      actor: ACTOR,
      documents: [...documents].map(([id, name]) => ({ id, name })),
      actions: actions.names(),
      proofs: PROOFS,
    });
    return;
  }

  if (req.method === 'POST' && path === '/api/actions') {
    const body = await readJson(req);
    const issued = await gate.issue({
      action: String(body.action ?? ''),
      actorId: ACTOR,
      targetId: body.targetId ? String(body.targetId) : null,
      context: { risk: Number(body.risk ?? 0) },
      metadata: { requestedBy: ACTOR },
    });
    send(res, 201, issued);
    return;
  }

  const actionMatch = /^\/api\/actions\/([^/]+)(\/verify|\/redeem|\/audit)?$/.exec(path);
  if (actionMatch) {
    const ticketId = decodeURIComponent(actionMatch[1]);
    const sub = actionMatch[2] ?? '';

    if (req.method === 'GET' && sub === '') {
      send(res, 200, await gate.progress(ticketId, ACTOR));
      return;
    }
    if (req.method === 'GET' && sub === '/audit') {
      send(res, 200, gate.explain(ticketId));
      return;
    }
    if (req.method === 'POST' && sub === '/verify') {
      const body = await readJson(req);
      const kind = String(body.kind ?? '');
      const expected = PROOFS[kind];
      if (!expected) { send(res, 400, { code: 'unknown_kind', message: `demo has no provider for ${kind}` }); return; }
      if (String(body.proof ?? '') !== expected) {
        send(res, 400, { code: 'verification_failed', message: `expected proof ${expected} for ${kind}` });
        return;
      }
      send(res, 200, await gate.satisfy(ticketId, kind));
      return;
    }
    if (req.method === 'POST' && sub === '/redeem') {
      const body = await readJson(req);
      try {
        const result = await gate.redeem({
          ticketId,
          actorId: ACTOR,
          targetId: body.targetId ? String(body.targetId) : null,
          payload: body.payload,
        });
        send(res, 200, { result });
      } catch (error) {
        // Ticket refusals keep their codes; a failure inside the action is the demo's own
        // business error, not a ticket error, so it gets its own shape.
        if (error instanceof TicketError) throw error;
        send(res, 400, { code: 'action_failed', message: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
  }

  if (req.method === 'POST' && path === '/api/simulate/verified') {
    const body = await readJson(req);
    gate.rememberVerification({ actorId: ACTOR, kind: String(body.kind ?? '') });
    send(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && path === '/api/reset') {
    documents = initialDocuments();
    send(res, 200, { ok: true });
    return;
  }

  send(res, 404, { code: 'not_found', message: `${req.method} ${path}` });
}

createServer((req, res) => {
  route(req, res).catch(error => fail(res, error));
}).listen(PORT, '127.0.0.1', () => {
  console.log(`action-ticket demo -> http://127.0.0.1:${PORT}`);
});
