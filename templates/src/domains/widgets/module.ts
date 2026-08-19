// The domain's ONE export — its table of contents. Every operation and
// reaction, one line each. The composition root (src/init.ts) composes all
// modules in a single call; nothing here runs until then, and handler
// factories stay lazy (constructed on first dispatch).
import { defineModule } from '@mcorrigan89/kernel';
import type { AppDeps } from '../../deps.js';
import { WidgetArchivedEvent } from './events.js';
import { ArchiveWidgetCommand, archiveWidgetHandler } from './operations/archive-widget.js';
import { CreateWidgetCommand, createWidgetHandler } from './operations/create-widget.js';
import { GetWidgetQuery, getWidgetHandler } from './operations/get-widget.js';
import {
  RecordWidgetAuditCommand,
  recordWidgetAuditHandler,
} from './operations/record-widget-audit.js';
import { widgetAuditor } from './reactions/widget-auditor.js';

export const widgetsModule = defineModule<AppDeps>('widgets', (m) => {
  m.command(CreateWidgetCommand, createWidgetHandler);
  m.command(ArchiveWidgetCommand, archiveWidgetHandler);
  m.command(RecordWidgetAuditCommand, recordWidgetAuditHandler);
  m.query(GetWidgetQuery, getWidgetHandler);
  m.on(WidgetArchivedEvent, 'widget-auditor', widgetAuditor);
});
