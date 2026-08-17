// The domain's output shapes. The .describe() strings become the agent
// tools' "Result fields" glossary — write them for a reader who has never
// seen the schema.
import { z } from 'zod';
import type { Widget } from './entities/widget.js';

export const widgetDTO = z.object({
  id: z.uuid(),
  title: z.string().describe('Human-facing name'),
  archived: z.boolean().describe('Archived widgets are read-only'),
});

export type WidgetDTO = z.output<typeof widgetDTO>;

export const toDTO = (widget: Widget): WidgetDTO => ({
  id: widget.id,
  title: widget.title,
  archived: widget.archived,
});
