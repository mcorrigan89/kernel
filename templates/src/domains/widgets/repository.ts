// Persistence for this aggregate, written for the in-memory db. The one rule
// that survives any ORM swap: get the client via txStorage.getClient() so
// writes join the command's ambient transaction.
import { rootClient, Tx, txStorage } from '../../db.js';
import { Widget, type WidgetRow } from './entities/widget.js';

const widgets = () => rootClient.table<WidgetRow>('widgets');

export function saveWidget(widget: Widget): void {
  const row: WidgetRow = { id: widget.id, title: widget.title, archived: widget.archived };
  const client = txStorage.getClient(rootClient); // the ambient tx inside a command
  if (client instanceof Tx) client.stage(() => widgets().set(row.id, row));
  else widgets().set(row.id, row);
}

export function findWidgetRow(widgetId: string): WidgetRow | undefined {
  return widgets().get(widgetId);
}
