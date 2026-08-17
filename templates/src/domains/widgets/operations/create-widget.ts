// One operation, one file: the message (wire contract + catalog entry +
// agent tool) and its handler, together — they change together.
import { ok } from 'neverthrow';
import { z } from 'zod';
import type { AppDeps } from '../../../deps.js';
import { command } from '../../../messages.js';
import { toDTO, widgetDTO } from '../dto.js';
import { Widget } from '../entities/widget.js';
import { saveWidget } from '../repository.js';

export class CreateWidgetCommand extends command({
  name: 'widgets.create',
  module: 'widgets',                    // entitlement: what the org bought
  permission: 'widgets:write',          // authorization: who the caller is
  description: 'Create a widget with the given title.',
  input: z.object({ title: z.string().min(1).describe('Human-facing name') }),
  output: widgetDTO,
  agent: { expose: true },
}) {}

export const createWidgetHandler = (deps: AppDeps) => ({
  async handle(msg: InstanceType<typeof CreateWidgetCommand>) {
    const widget = Widget.create(msg.payload.title);   // the entity raises the event
    saveWidget(widget);
    await deps.eventBus.publish(widget.publishEvents()); // atomic with the save
    return ok(toDTO(widget));
  },
});
