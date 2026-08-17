import { err, ok } from 'neverthrow';
import { z } from 'zod';
import { query } from '../../../messages.js';
import { widgetDTO } from '../dto.js';
import { WidgetNotFound } from '../errors.js';
import { findWidgetRow } from '../repository.js';

export class GetWidgetQuery extends query({
  name: 'widgets.get',
  module: 'widgets',
  permission: 'widgets:read',
  description: 'Fetch one widget by id.',
  input: z.object({ widgetId: z.uuid() }),
  output: widgetDTO,
  agent: { expose: true },
}) {}

export const getWidgetHandler = () => ({
  async handle(msg: InstanceType<typeof GetWidgetQuery>) {
    const row = findWidgetRow(msg.payload.widgetId);
    return row ? ok(row) : err(new WidgetNotFound(`widget ${msg.payload.widgetId} not found`));
  },
});
