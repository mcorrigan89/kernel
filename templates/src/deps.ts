// The app-wide dependency bag every module's factories receive. Buses are
// always here; add repositories and services as the app grows — the type is
// the single source of truth for what a handler may depend on.
import type { CommandBus, IEventBus } from '@mcorrigan89/kernel';

export interface AppDeps {
  commandBus: CommandBus;
  eventBus: IEventBus;
}
