// The rule-enforcing operation: the ENTITY refuses invalid transitions; the
// handler just orchestrates. An Err return rolls back everything — state,
// event-log rows, deliveries.
import { err, ok } from 'neverthrow';
import { z } from 'zod';
import type { AppDeps } from '../../../deps.js';
import { command } from '../../../messages.js';
import { toDTO, widgetDTO } from '../dto.js';
import { Widget } from '../entities/widget.js';
import { WidgetNotFound } from '../errors.js';
import { findWidgetRow, saveWidget } from '../repository.js';

export class ArchiveWidgetCommand extends command({
  name: 'widgets.archive',
  module: 'widgets',
  permission: 'widgets:write',
  description: 'Archive a widget, making it read-only. Call only when the user confirms.',
  input: z.object({ widgetId: z.uuid() }),
  output: widgetDTO,
  agent: { expose: true },
}) {}

export const archiveWidgetHandler = (deps: AppDeps) => ({
  async handle(msg: InstanceType<typeof ArchiveWidgetCommand>) {
    const row = findWidgetRow(msg.payload.widgetId);
    if (!row) return err(new WidgetNotFound(`widget ${msg.payload.widgetId} not found`));
    const widget = Widget.fromRow(row);
    const archived = widget.archive();        // the entity enforces the rule
    if (archived.isErr()) return err(archived.error);
    saveWidget(widget);
    await deps.eventBus.publish(widget.publishEvents());
    return ok(toDTO(widget));
  },
});
