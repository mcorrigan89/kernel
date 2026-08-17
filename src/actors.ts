// The classic five-actor preset — opt in with a single side-effect import:
//
//   import '@mcorrigan89/kernel/actors';
//
// This file augments the core's (empty) ActorRegistry. Apps with a smaller
// or different vocabulary skip this import and declare their own members —
// see ActorRegistry in context.ts. The import is type-level in effect (the
// runtime module is empty), but a real import keeps bundlers and TS happy.
import './context.js';

declare module './context.js' {
  interface ActorRegistry {
    /** a person, acting directly */
    user: { userId: string };
    /** a conversational agent acting for a user */
    agent: { userId: string };
    /** an automation rule */
    rule: { ruleId: string };
    /** reactive subscribers, jobs — machine actors with a name */
    system: { name: string };
    /** data seeding */
    seed: Record<never, never>;
  }
}
