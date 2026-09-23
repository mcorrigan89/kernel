// ═══ Config surfaces: tenant configuration as a declared, desired-state document
//
// The agent transport derives itself from the catalog: one self-describing
// message, and every surface follows. A BLUEPRINT — a document that says
// what a tenant's configuration should be — needs one more fact per kind of
// configuration: what constitutes "the configuration" of a thing. A domain
// declares that beside its commands:
//
//   m.configSurface({
//     key: 'feeSchedule',            // the blueprint section
//     scope: 'recordType',           // an app-named scope; 'org' is the root
//     read: RecordTypesConfigQuery,  // cataloged query whose output holds the document
//     write: SaveRecordTypeCommand,  // cataloged command whose input accepts it
//     schema: feeScheduleItems,      // the section's document (zod)
//     select: (out, scope) => …,     // the document for THIS scope from read's output
//     keyOf: (item) => item.name,    // stable key per item → $ref targets, per-item diffs
//     dependsOn: ['form', 'facts'],  // planner ordering
//     hint: 'one paragraph for the compiler',
//     describe: (doc) => markdown,   // app prose for the renderer (optional — generic fallback)
//     evaluator: (doc, facts) => …,  // what examples assert against (optional)
//   });
//
// From the registry of those declarations the kernel derives the blueprint
// schema, the differ, the planner, the applier, the example runner, the
// rendered spec and the compile prompt — the app writes the words, not the
// machinery. And a domain that FORGETS the declaration fails at boot: the
// compose-time cross-check (surfaceCrossCheck) refuses a config-owning
// command that belongs to no surface, an unregistered read/write, a cycle in
// dependsOn, or a testable surface without an evaluator.
//
// Pure layer: types and a registry class. No bus, no I/O.

import type { Catalog } from '../catalog.js';
import type { MessageClass } from '../messages.js';
import type { z } from 'zod';

/** a scope reference by STABLE KEY — { recordType: 'Building Permit' } — never
 *  by id, so blueprints read in a diff and travel between environments */
export type ScopeRef = Record<string, string>;

export interface ConfigSurface<TDocument = unknown> {
  /** the blueprint section; unique across the registry */
  key: string;
  /** the scope this surface belongs to: 'org' (the root) or an app-named
   *  scope such as 'recordType'. The planner orders across scopes. */
  scope: string;
  /** a human title for the rendered section (default: the key) */
  title?: string | undefined;
  /** cataloged query whose output carries the current document(s) */
  read: MessageClass;
  /** cataloged command whose input accepts the desired document */
  write: MessageClass;
  /** companions that also write this surface (activate/deactivate/set_status)
   *  — so the cross-check knows they are accounted for */
  alsoWrites?: MessageClass[] | undefined;
  /** the section's document */
  schema: z.ZodType<TDocument>;
  /** the input `read` is dispatched with for a scope (default: {}) — for
   *  reads that take the scope as input rather than listing everything */
  readInput?: ((scope: ScopeRef) => unknown) | undefined;
  /** pick THIS scope's document out of read's output. Receives the parsed
   *  output and the scope ref the blueprint is for. Return undefined for
   *  "nothing configured yet". */
  select: (readOutput: unknown, scope: ScopeRef) => TDocument | undefined;
  /** the stable key of one item, when the document is a list — enables
   *  `$ref … item:` targets and per-item diffs; omit for whole-document
   *  surfaces */
  keyOf?: ((item: unknown) => string) | undefined;
  /** surfaces whose changes must land before this one's */
  dependsOn?: string[] | undefined;
  /** one paragraph for the compiler: what this configuration is, how it is
   *  expressed, what it may reference */
  hint: string;
  /** app prose for the renderer; without it the kernel renders a generic
   *  key/value listing so the section is never missing from a spec */
  describe?: ((document: TDocument, context: DescribeContext) => string) | undefined;
  /** what an example asserts against: the pure evaluation of this document
   *  over a fact bag (fees assessed, gate verdicts, visible fields…) */
  evaluator?: ((document: TDocument, facts: Record<string, unknown>) => unknown) | undefined;
  /** false = examples cannot test this surface (imports, external state);
   *  the cross-check then does not demand an evaluator */
  testable?: boolean | undefined;
  /** how an example's expectation is compared with the evaluator's output;
   *  default: canonical-JSON equality. A surface may accept a friendlier
   *  expectation than its raw output ("total: 57000" for a fee schedule).
   *  Return one line per mismatch; [] when they agree. */
  compare?: ((actual: unknown, expected: unknown) => string[]) | undefined;
  /** what a removed item becomes when a spec stops mentioning it:
   *  keep (default — the plan says "left in place"), retire, or delete */
  onRemoved?: 'keep' | 'retire' | 'delete' | undefined;
  /** app feasibility: reasons this document cannot be applied ("condition
   *  names fact X, which the org does not have"). Called with the resolved
   *  document; return [] when fine. A reason is a sentence, or a finding
   *  with FIXES — edits that would resolve it, offered to the person as
   *  buttons ("add the question", "remove the condition"). */
  check?: ((document: TDocument, context: CheckContext) => (string | CheckFinding)[]) | undefined;
  /** how a desired section becomes dispatches: the write steps — each a
   *  cataloged command and its input — that make live config equal the
   *  document. Several surfaces may produce the SAME step (a type's
   *  settings, fees and gates all save one record type); the applier
   *  dispatches each distinct step once. Removed items arrive as changes
   *  with their `onRemoved` policy; emit a retire/delete step or nothing. */
  toWrite?: ((context: WriteContext<TDocument>) => WriteStep[]) | undefined;
}

export interface WriteStep {
  /** the command to dispatch — `write` or one of `alsoWrites` */
  command: MessageClass;
  input: unknown;
  /** one line for the plan and the apply record: "save record type Fence Permit" */
  label: string;
}

export interface WriteContext<TDocument = unknown> {
  scope: ScopeRef;
  /** the desired section (resolved) */
  desired: TDocument;
  /** the live section, or undefined when not configured */
  current: TDocument | undefined;
  /** the raw output of this surface's `read` for the scope — where ids live */
  raw: unknown;
  /** every surface's raw read output — for ids another surface owns */
  raws: Record<string, unknown>;
  /** every desired section of the blueprint, resolved */
  sections: Record<string, unknown>;
  /** every live section of the scope */
  currentSections: Record<string, unknown>;
  /** this surface's changes, as the plan computed them */
  changes: import('./diff.js').Change[];
}

/** One way to resolve a blocker: a label for the button and the edit it
 *  makes — a `blueprints.patch` input, so pressing it is validated and
 *  re-planned like any other edit. */
export interface BlockerFix {
  label: string;
  patch: {
    section: string;
    op: 'replace' | 'set' | 'remove';
    document?: unknown;
    key?: string | undefined;
  };
}

/** what a check may return instead of a bare sentence */
export interface CheckFinding {
  message: string;
  fixes?: BlockerFix[] | undefined;
}

export interface DescribeContext {
  scope: ScopeRef;
  /** label a referenced thing the way the UI would — the app's lookup */
  label: (surfaceKey: string, itemKey: string) => string;
}

export interface CheckContext {
  scope: ScopeRef;
  /** the other sections of the same blueprint, resolved */
  sections: Record<string, unknown>;
  /** whatever the app handed planBlueprint — a fact vocabulary, say */
  app?: unknown;
  /** every surface's raw read output for the scope — where ids live */
  raws: Record<string, unknown>;
}

export interface SurfaceCrossCheck {
  /** a surface whose read/write is not a registered message (or the wrong kind) */
  unregistered: { surface: string; role: 'read' | 'write' | 'alsoWrites'; message: string }[];
  /** commands in a config-owning module that no surface writes */
  orphanCommands: { message: string; module: string }[];
  /** surfaces that are testable but declare no evaluator */
  untestable: string[];
  /** dependsOn naming an undeclared surface */
  unknownDependencies: { surface: string; dependsOn: string }[];
  /** a dependsOn cycle, as the keys involved */
  cycles: string[][];
  /** surfaces that declare no toWrite — a blueprint can plan but never apply them */
  unappliable: string[];
}

export interface SurfaceRegistryOptions {
  /** entitlement modules whose commands are all tenant configuration */
  configModules?: string[];
  /** catalog namespaces (the part before the dot — 'record_types', 'forms')
   *  whose commands are tenant configuration; for apps whose modules mix
   *  casework and config */
  configNamespaces?: string[];
  /** commands inside a config module/namespace that are NOT configuration
   *  (an import, a reindex) — named, so the exemption is reviewable */
  exempt?: string[];
}

/** The composed registry of surfaces — hand one to composeModules as
 *  `buses.surfaces` and every module's configSurface() lands here. Name what
 *  owns tenant configuration up front (modules and/or namespaces): a command
 *  there that no surface writes is an orphan the cross-check refuses — the
 *  "forgot to declare" the whole derivation property depends on catching. */
export class SurfaceRegistry {
  private readonly surfaces = new Map<string, ConfigSurface>();
  readonly configModules: Set<string>;
  readonly configNamespaces: Set<string>;
  readonly exempt: Set<string>;

  constructor(options: SurfaceRegistryOptions = {}) {
    this.configModules = new Set(options.configModules ?? []);
    this.configNamespaces = new Set(options.configNamespaces ?? []);
    this.exempt = new Set(options.exempt ?? []);
  }

  /** is this catalog entry tenant configuration by the app's own rule? */
  ownsConfig(entry: { name: string; module: string }): boolean {
    if (this.exempt.has(entry.name)) return false;
    const namespace = entry.name.split('.')[0] ?? '';
    return this.configModules.has(entry.module) || this.configNamespaces.has(namespace);
  }

  declare<T>(surface: ConfigSurface<T>): this {
    if (this.surfaces.has(surface.key)) {
      throw new Error(`config surface '${surface.key}' is declared twice`);
    }
    this.surfaces.set(surface.key, surface as ConfigSurface);
    return this;
  }

  get(key: string): ConfigSurface | undefined {
    return this.surfaces.get(key);
  }

  list(): ConfigSurface[] {
    return [...this.surfaces.values()];
  }

  /** the surfaces of one scope, in dependency order */
  forScope(scope: string): ConfigSurface[] {
    return this.ordered().filter((s) => s.scope === scope);
  }

  /** every surface in dependency order (a topological sort; cycles are
   *  refused by the cross-check, and reported here as a thrown error) */
  ordered(): ConfigSurface[] {
    const out: ConfigSurface[] = [];
    const state = new Map<string, 'visiting' | 'done'>();
    const visit = (key: string, trail: string[]) => {
      const s = this.surfaces.get(key);
      if (!s) return;
      const seen = state.get(key);
      if (seen === 'done') return;
      if (seen === 'visiting') {
        throw new Error(`config surfaces: dependency cycle ${[...trail, key].join(' → ')}`);
      }
      state.set(key, 'visiting');
      for (const dep of s.dependsOn ?? []) visit(dep, [...trail, key]);
      state.set(key, 'done');
      out.push(s);
    };
    for (const key of this.surfaces.keys()) visit(key, []);
    return out;
  }

  /** Validate the declarations against the catalog. composeModules THROWS
   *  on any finding when both a registry and a catalog are composed. */
  crossCheck(catalog: Catalog): SurfaceCrossCheck {
    const report: SurfaceCrossCheck = {
      unregistered: [],
      orphanCommands: [],
      untestable: [],
      unknownDependencies: [],
      cycles: [],
      unappliable: [],
    };
    const written = new Set<string>();
    for (const s of this.surfaces.values()) {
      const check = (role: 'read' | 'write' | 'alsoWrites', ctor: MessageClass, kind: string) => {
        const entry = catalog.get(ctor.messageName);
        if (!entry || entry.kind !== kind) {
          report.unregistered.push({ surface: s.key, role, message: ctor.messageName });
        }
      };
      check('read', s.read, 'query');
      check('write', s.write, 'command');
      written.add(s.write.messageName);
      for (const also of s.alsoWrites ?? []) {
        check('alsoWrites', also, 'command');
        written.add(also.messageName);
      }
      if (s.testable !== false && !s.evaluator) report.untestable.push(s.key);
      if (!s.toWrite) report.unappliable.push(s.key);
      for (const dep of s.dependsOn ?? []) {
        if (!this.surfaces.has(dep))
          report.unknownDependencies.push({ surface: s.key, dependsOn: dep });
      }
    }
    for (const entry of catalog.list()) {
      if (entry.kind !== 'command' || !this.ownsConfig(entry)) continue;
      if (!written.has(entry.name)) {
        report.orphanCommands.push({ message: entry.name, module: entry.module });
      }
    }
    report.cycles = this.findCycles();
    return report;
  }

  private findCycles(): string[][] {
    const cycles: string[][] = [];
    const state = new Map<string, 'visiting' | 'done'>();
    const visit = (key: string, trail: string[]) => {
      const s = this.surfaces.get(key);
      if (!s) return;
      const seen = state.get(key);
      if (seen === 'done') return;
      if (seen === 'visiting') {
        const start = trail.indexOf(key);
        cycles.push([...trail.slice(start), key]);
        return;
      }
      state.set(key, 'visiting');
      for (const dep of s.dependsOn ?? []) visit(dep, [...trail, key]);
      state.set(key, 'done');
    };
    for (const key of this.surfaces.keys()) visit(key, []);
    return cycles;
  }
}

/** the cross-check as boot-stopping prose — what composeModules throws */
export function surfaceProblems(report: SurfaceCrossCheck): string[] {
  return [
    ...report.unregistered.map(
      (u) =>
        `surface '${u.surface}': ${u.role} '${u.message}' is not a registered ${u.role === 'read' ? 'query' : 'command'}`,
    ),
    ...report.orphanCommands.map(
      (o) =>
        `'${o.message}' writes tenant config (module '${o.module}') but belongs to no config surface`,
    ),
    ...report.untestable.map(
      (s) => `surface '${s}' is testable but declares no evaluator (or set testable: false)`,
    ),
    ...report.unknownDependencies.map(
      (d) => `surface '${d.surface}' depends on undeclared surface '${d.dependsOn}'`,
    ),
    ...report.cycles.map((c) => `dependency cycle ${c.join(' → ')}`),
    ...report.unappliable.map(
      (s) => `surface '${s}' declares no toWrite — it can be planned but never applied`,
    ),
  ];
}
