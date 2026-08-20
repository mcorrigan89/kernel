import type { AgentExposure, MessageClass } from './messages.js';
import type { z } from 'zod';

export interface CatalogEntry {
  name: string;
  kind: 'command' | 'query';
  module: string;
  description: string;
  /** wire input schema — identity-free; what tools/routes validate against */
  input: z.ZodType;
  /** success-value schema — feeds result glossaries / MCP outputSchema */
  output: z.ZodType;
  permission?: string | undefined;
  agent?: AgentExposure | undefined;
  /** identity keys the bus must find on ctx.identity at dispatch */
  identityRequired?: readonly string[] | undefined;
  ctor: MessageClass;
}

// The machine-readable inventory of everything the system can do. Populated
// as a side effect of bus registration; consumed by whatever surfaces you
// build on it — entitlement checks, agent tool lists, MCP servers, REST
// route generation, automation action vocabularies.
//
// The catalog is METADATA, not routing — dispatch goes through the buses'
// own registries. Its job is to let every surface derive itself from one
// definition, so adding an operation teaches all of them at once; there is
// no list to forget to update.
export class Catalog {
  private entries = new Map<string, CatalogEntry>();

  add(ctor: MessageClass): void {
    if (this.entries.has(ctor.messageName)) {
      throw new Error(`catalog: duplicate message name '${ctor.messageName}'`);
    }
    this.entries.set(ctor.messageName, {
      name: ctor.messageName,
      kind: ctor.messageKind,
      module: ctor.module,
      description: ctor.description,
      input: ctor.input,
      output: ctor.output,
      permission: ctor.permission,
      agent: ctor.agent,
      identityRequired: ctor.identityRequired,
      ctor,
    });
  }

  get(name: string): CatalogEntry | undefined {
    return this.entries.get(name);
  }

  /** Sorted for stable ordering — agent surfaces show the same inventory in
   *  the same order every time (prompt-cache friendly, too). */
  list(): CatalogEntry[] {
    return [...this.entries.values()].toSorted((a, b) => a.name.localeCompare(b.name));
  }
}
