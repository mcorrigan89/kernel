// Domain events — facts, named in the past tense. Raised by the entity,
// published by handlers, logged atomically with the state change.
import { defineEvent } from '@mcorrigan89/kernel';

export class WidgetCreatedEvent extends defineEvent<{
  widgetId: string;
  title: string;
}>('widgets.created') {}

export class WidgetArchivedEvent extends defineEvent<{ widgetId: string }>('widgets.archived') {}

/** raised by the system reaction — hop 1 in the causal chain */
export class WidgetAuditRecordedEvent extends defineEvent<{ widgetId: string }>(
  'widgets.audit_recorded',
) {}
