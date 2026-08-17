// The HTTP transport: routes are thin adapters — build a fresh CallerContext
// from the request, construct a message, send it on the bus, translate the
// Result. No business logic lives here. Start with: node src/server.ts
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { DomainError, type CallerContext, type ErrorKind } from '@mcorrigan89/kernel';
import { makeCallerContext } from './context.js';
import { commandBus, queryBus } from './init.js';
import type { AppIdentity } from './messages.js';

const HTTP_STATUS: Record<ErrorKind, 400 | 403 | 404 | 409 | 500 | 503> = {
  validation: 400,
  not_found: 404,
  conflict: 409,
  permission: 403,
  entitlement: 403,
  transient: 503,
  internal: 500,
};

function respond(
  c: { json: (body: unknown, status?: 200 | 400 | 403 | 404 | 409 | 500 | 503) => Response },
  result: { isErr(): boolean; error?: unknown; value?: unknown },
) {
  if (!result.isErr()) return c.json({ status: 'success', data: result.value });
  const e = result.error;
  const known = e instanceof DomainError;
  return c.json(
    {
      status: 'error',
      code: known ? e.code : 'internal_error',
      message: known ? e.userMessage : 'Something went wrong.',
    },
    known ? HTTP_STATUS[e.kind] : 500,
  );
}

const app = new Hono<{ Variables: { ctx: CallerContext<AppIdentity> } }>();

// demo auth: x-user-id names the caller. TODO: replace with real session
// resolution. The point that must survive: ctx is built fresh EVERY request.
app.use('*', async (c, next) => {
  const userId = c.req.header('x-user-id') ?? 'anonymous';
  c.set('ctx', makeCallerContext({ userId }));
  await next();
});

app.get('/health', (c) => c.json({ ok: true }));

// Route pattern — one thin adapter per operation:
//
//   app.post('/widgets', async (c) => {
//     const body = await c.req.json().catch(() => ({}));
//     return respond(c, await commandBus.send(new CreateWidgetCommand(body), c.get('ctx')));
//   });
//   app.get('/widgets/:id', async (c) =>
//     respond(c, await queryBus.send(new GetWidgetQuery({ widgetId: c.req.param('id') }), c.get('ctx'))));
void commandBus;
void queryBus;
void respond;

serve({ fetch: app.fetch, port: Number(process.env['PORT'] ?? 3000) }, (info) => {
  console.log(`listening on http://localhost:${info.port}`);
});
