// The domain's factory — its table of contents. Every operation and
// reaction, one line each. The factory takes THIS domain's typed deps (its
// own list, never an app-wide bag: deleting the domain deletes the list) and
// the wire callback closes over them. The composition root (src/init.ts)
// calls the factory and composes all modules in a single call; nothing here
// runs until then, and handler factories stay lazy (constructed on first
// dispatch).
import { defineModule, type CommandBus, type IEventBus } from '@mcorrigan89/kernel';
import { WidgetArchivedEvent } from './events.js';
import { ArchiveWidgetCommand, archiveWidgetHandler } from './operations/archive-widget.js';
import { CreateWidgetCommand, createWidgetHandler } from './operations/create-widget.js';
import { GetWidgetQuery, getWidgetHandler } from './operations/get-widget.js';
import {
  RecordWidgetAuditCommand,
  recordWidgetAuditHandler,
} from './operations/record-widget-audit.js';
import { widgetAuditor } from './reactions/widget-auditor.js';

/** What this domain needs of the app — repositories and services join this
 *  list as the domain grows. */
export interface WidgetsDeps {
  commandBus: CommandBus;
  eventBus: IEventBus;
}

export function widgetsModule(deps: WidgetsDeps) {
  return defineModule('widgets', (m) => {
    m.command(CreateWidgetCommand, () => createWidgetHandler(deps));
    m.command(ArchiveWidgetCommand, () => archiveWidgetHandler(deps));
    m.command(RecordWidgetAuditCommand, () => recordWidgetAuditHandler(deps));
    m.query(GetWidgetQuery, getWidgetHandler);
    m.on(WidgetArchivedEvent, 'widget-auditor', () => widgetAuditor(deps));
  });
}
