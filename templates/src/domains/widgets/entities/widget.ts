// The aggregate: state + the rules that guard it + the events it raises.
// Entities enforce invariants and raise events; handlers orchestrate and
// publish. Business rules live HERE, not in handlers.
import { err, ok } from 'neverthrow';
import { BaseEntity } from '@mcorrigan89/kernel';
import { WidgetAlreadyArchived } from '../errors.js';
import { WidgetArchivedEvent, WidgetCreatedEvent } from '../events.js';

export interface WidgetRow {
  id: string;
  title: string;
  archived: boolean;
}

export class Widget extends BaseEntity {
  title: string;
  archived = false;

  private constructor(id: string, title: string) {
    super(id);
    this.title = title;
  }

  static create(title: string): Widget {
    const widget = new Widget(crypto.randomUUID(), title);
    widget.addEvent(new WidgetCreatedEvent({ widgetId: widget.id, title }));
    return widget;
  }

  static fromRow(row: WidgetRow): Widget {
    const widget = new Widget(row.id, row.title);
    widget.archived = row.archived;
    return widget;
  }

  archive() {
    if (this.archived) return err(new WidgetAlreadyArchived(`widget ${this.id} already archived`));
    this.archived = true;
    this.addEvent(new WidgetArchivedEvent({ widgetId: this.id }));
    return ok(undefined);
  }
}
