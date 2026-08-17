// Persistence for this aggregate. The one rule that survives any ORM: get
// the client via txStorage.getClient() so queries join the command's ambient
// transaction — that is the entire integration.
import { rootClient, txStorage } from '../../db.js';
import type { Widget, WidgetRow } from './entities/widget.js';

export function saveWidget(widget: Widget): void {
  const client = txStorage.getClient(rootClient); // your tx client inside a command
  void client;
  void widget;
  // TODO: upsert the row with `client`, e.g. (Prisma)
  //   await (client as PrismaTx).widget.upsert({ where: { id: widget.id }, create: {...}, update: {...} });
  throw new Error('TODO: implement saveWidget with your ORM');
}

export function findWidgetRow(widgetId: string): WidgetRow | undefined {
  const client = txStorage.getClient(rootClient);
  void client;
  void widgetId;
  // TODO: select the row with `client`
  throw new Error('TODO: implement findWidgetRow with your ORM');
}
