// A reactive subscriber: event in -> command back out, causal chain intact.
// reactionContext sets hop+1 and causation = the triggering event's log row;
// the actor is the SYSTEM (recorded as such), never the person who caused
// the original event. The stable name ('widget-auditor' in module.ts) is the
// delivery-tracking key a durable bus retries by.
import { reactionContext, type EventMeta } from '@mcorrigan89/kernel';
import type { WidgetsDeps } from '../module.js';
import { systemGrants, systemIdentity } from '../../../identity.js';
import type { WidgetArchivedEvent } from '../events.js';
import { RecordWidgetAuditCommand } from '../operations/record-widget-audit.js';

export const widgetAuditor = (deps: WidgetsDeps) => ({
  handle: (event: InstanceType<typeof WidgetArchivedEvent>, meta: EventMeta) =>
    deps.commandBus
      .send(
        new RecordWidgetAuditCommand({ widgetId: event.data.widgetId }),
        reactionContext({
          meta, // -> hop+1, causation = the widgets.archived row
          actor: { type: 'system', name: 'widget-auditor' },
          grants: systemGrants,
          identity: systemIdentity,
        }),
      )
      .then(() => undefined),
});
