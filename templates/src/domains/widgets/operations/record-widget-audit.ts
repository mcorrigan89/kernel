// An INTERNAL operation — dispatched by the widget-auditor reaction, never a
// goal an agent should pursue directly, so agent.expose is false. It still
// goes through the full onion (validated, entitled, transactional, logged).
import { ok } from 'neverthrow';
import { z } from 'zod';
import type { WidgetsDeps } from '../module.js';
import { command } from '../../../messages.js';
import { WidgetAuditRecordedEvent } from '../events.js';

export class RecordWidgetAuditCommand extends command({
  name: 'widgets.record_audit',
  module: 'widgets',
  description: 'Record an audit entry for an archived widget (system reaction).',
  input: z.object({ widgetId: z.uuid() }),
  output: z.object({ recorded: z.boolean() }),
  agent: { expose: false }, // a consequence, never an agent goal
}) {}

export const recordWidgetAuditHandler = (deps: WidgetsDeps) => ({
  async handle(msg: InstanceType<typeof RecordWidgetAuditCommand>) {
    // TODO: real audit work. The published event lands at hop 1 with
    // causation pointing at the widgets.archived row that triggered it.
    await deps.eventBus.publish([new WidgetAuditRecordedEvent({ widgetId: msg.payload.widgetId })]);
    return ok({ recorded: true });
  },
});
