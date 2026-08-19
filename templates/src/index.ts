// A demo scenario exercising the scaffold end to end. Run: node src/index.ts
// (after `pnpm build`-style compilation, or via tsx). Delete this file when
// the real app takes over — the HTTP transport lives in server.ts.
import { agentTools } from '@mcorrigan89/kernel/agent';
import { makeCallerContext } from './context.js';
import { rootClient } from './db.js';
import { CreateWidgetCommand } from './domains/widgets/operations/create-widget.js';
import { ArchiveWidgetCommand } from './domains/widgets/operations/archive-widget.js';
import { catalog, commandBus, queryBus } from './init.js';

const ctx = makeCallerContext({ userId: 'alice' });

const created = await commandBus.send(new CreateWidgetCommand({ title: 'first widget' }), ctx);
const widget = created._unsafeUnwrap();
console.log('created:', widget.id, widget.title);

const archived = await commandBus.send(new ArchiveWidgetCommand({ widgetId: widget.id }), ctx);
console.log('archived:', archived.isOk());

// conflict: the entity refuses, everything rolls back, the error is a value
const again = await commandBus.send(new ArchiveWidgetCommand({ widgetId: widget.id }), ctx);
console.log(
  'second archive:',
  again.isErr() ? `refused (${again._unsafeUnwrapErr().code})` : 'BUG',
);

// entitlement: a reader cannot write
const reader = makeCallerContext({
  userId: 'bob',
  grants: { modules: new Set(['widgets']), permissions: new Set(['widgets:read']) },
});
const denied = await commandBus.send(new ArchiveWidgetCommand({ widgetId: widget.id }), reader);
console.log(
  'reader archiving:',
  denied.isErr() ? `denied (${denied._unsafeUnwrapErr().code})` : 'BUG',
);

// the agent inventory, grants-filtered, glossaries included
const tools = agentTools({ catalog, commandBus, queryBus }, ctx);
console.log(
  'agent tools:',
  tools.map((tool) => tool.name),
);

// the event log — the causal chain, readable
console.log('\nevent log (actor · hop · causation):');
for (const row of rootClient.eventLog) {
  console.log(
    `  ${row.id}  ${row.type.padEnd(24)} ${row.actor.padEnd(7)} hop=${row.hop}  ${row.causation ? '<- ' + row.causation : ''}`,
  );
}
