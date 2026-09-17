// ═══ The merged fact catalog: code facts + data definitions, one registry ═══
//
// Two sources, one shape. Code facts arrive as CodeFactSets — a defineFacts
// registry paired with a TOTAL resolver map (one function per key, typed by
// the registry, so a fact cannot be declared without being resolvable).
// Data definitions arrive as FactDefinition documents from the app's
// repository. factCatalog() folds both into the registry every consumer
// reads: descriptors for builders and agents, definitions for the resolver,
// versions for evaluation records.
//
// Assembly is DEFENSIVE about data and STRICT about code: a stored
// definition that no longer validates (its path names a property the app
// renamed) is excluded and named in `problems` — a rule reading it fails
// closed, nothing crashes; two code sets claiming one key is a boot-time
// throw, because that is a programmer error the compiler could not catch.
//
// Pure layer: no kernel imports. Assemble per request when definitions are
// per tenant — it is a few Map inserts.

import type { FactRegistry, FactsOf } from '../rules/facts.js';
import type { FactDescriptor } from '../rules/rule.js';
import { factDefinition, factVersion, inScope, type FactDefinition } from './definition.js';
import { checkPath, type PropertyCatalog } from './path.js';

/** a resolver as the catalog holds it — the subject shape was checked at
 *  codeFacts(); `never` keeps every typed resolver assignable here */
export type CodeResolver = (root: never) => unknown;

/** a group of code facts about one subject: definitions + their resolvers */
export interface CodeFactSet {
  subject: string;
  definitions: FactDefinition[];
  resolvers: Record<string, CodeResolver>;
}

export interface CodeFactsOptions<F extends FactRegistry> {
  /** finite domains per key — dropdowns, report schemas, agent guesses */
  enumValues?: Partial<Record<keyof F & string, string[]>>;
  scope?: Record<string, string>;
}

/** A typed subject token: the name paths and refs use, carrying the loaded
 *  shape as a phantom type so resolvers are typed against it:
 *
 *    const RECORD = subject<RecordDetail>('record');
 *
 *  The same token names the subject in a FactGraph and in SubjectRefs. */
export interface Subject<S = unknown> {
  readonly name: string;
  /** phantom — never set; it is here so inference has something to bind S to */
  readonly _shape?: S;
}

export function subject<S>(name: string): Subject<S> {
  return { name };
}

/** the resolver map for a registry over a subject shape: one function per
 *  fact, TOTAL, each returning the fact's declared type or null */
export type FactResolvers<F extends FactRegistry, S> = {
  [K in keyof F]: (root: S) => FactsOf<F>[K];
};

/** Pair a typed registry with its resolvers — one function per fact, over
 *  the loaded subject. The map must be TOTAL and each resolver's return type
 *  is the fact's declared type (or null for "no value"):
 *
 *    const RECORD = subject<RecordDetail>('record');
 *    const recordFacts = codeFacts(RECORD, RECORD_FACTS, {
 *      'record.status':   (r) => r.status?.name ?? null,
 *      'record.is_draft': (r) => r.isDraft,
 *    });
 *
 *  What was one big mapper (factsFrom) becomes one small function per fact,
 *  so outcomes, errors, and versions are per fact too. */
export function codeFacts<S, const F extends FactRegistry>(
  of: Subject<S>,
  registry: F,
  resolvers: FactResolvers<F, S>,
  options: CodeFactsOptions<F> = {},
): CodeFactSet {
  const definitions = Object.entries(registry).map(([key, def]) =>
    factDefinition.parse({
      key,
      subject: of.name,
      type: def.type,
      label: def.label,
      description: def.description,
      enumValues: options.enumValues?.[key],
      recipe: { kind: 'code' },
      scope: options.scope ?? {},
    }),
  );
  return {
    subject: of.name,
    definitions,
    resolvers: resolvers as Record<string, CodeResolver>,
  };
}

/** where a fact came from: registered in code, DERIVED from the app's
 *  configuration (a form's fields, a GIS layer — data, but not authored as
 *  a fact), or stored as an authored definition */
export type FactSource = 'code' | 'config' | 'stored';

export interface CatalogedFact {
  definition: FactDefinition;
  source: FactSource;
  version: string;
  /** code facts only */
  resolver?: CodeResolver | undefined;
}

export interface FactCatalog {
  /** every fact in play, code first, in registration order */
  readonly facts: CatalogedFact[];
  /** stored definitions that were EXCLUDED, and why — surface these */
  readonly problems: { key: string; reason: string }[];
  get(key: string): CatalogedFact | undefined;
  /** the facts about one subject, optionally narrowed by a resolution scope */
  forSubject(subject: string, scope?: Record<string, string>): CatalogedFact[];
  /** the registry as builders and agents read it — one list, both sources */
  descriptors(): FactDescriptor[];
}

export interface FactCatalogArgs {
  code?: CodeFactSet[] | undefined;
  /** definitions the app DERIVES from its configuration at assembly time —
   *  validated like stored ones, listed as source 'config', never authored
   *  or removed through the facts messages */
  config?: FactDefinition[] | undefined;
  /** authored definitions from the repository — source 'stored' */
  definitions?: FactDefinition[] | undefined;
  /** when given, path definitions are re-checked against it */
  properties?: PropertyCatalog | undefined;
}

/** Validate ONE definition the way the catalog will: the recipe against the
 *  property catalog, the declared type against the path's terminal type. A
 *  null return is a valid definition. This is the save-time check the
 *  packaged module runs, exported so a builder can run it on a draft. */
export function validateDefinition(
  def: FactDefinition,
  properties: PropertyCatalog | undefined,
): string | null {
  switch (def.recipe.kind) {
    case 'code':
      return null;
    case 'path': {
      if (!properties) return null;
      const checked = checkPath(def.subject, def.recipe, properties);
      if (!checked.ok) return checked.reason;
      if (checked.type !== def.type) {
        return `path yields '${checked.type}', definition declares '${def.type}'`;
      }
      return null;
    }
  }
}

export function factCatalog(args: FactCatalogArgs): FactCatalog {
  const byKey = new Map<string, CatalogedFact>();
  const problems: FactCatalog['problems'] = [];

  for (const set of args.code ?? []) {
    for (const definition of set.definitions) {
      if (byKey.has(definition.key)) {
        throw new Error(`facts: '${definition.key}' is declared by two code fact sets`);
      }
      const resolver = set.resolvers[definition.key];
      if (!resolver) throw new Error(`facts: '${definition.key}' has no resolver`);
      byKey.set(definition.key, {
        definition,
        source: 'code',
        version: factVersion(definition),
        resolver,
      });
    }
  }

  const sources: [FactSource, FactDefinition[] | undefined][] = [
    ['config', args.config],
    ['stored', args.definitions],
  ];
  for (const [source, definitions] of sources) {
    for (const raw of definitions ?? []) {
      // documents are re-parsed defensively — the schema may have moved since
      // the row was written; a stale row is a named problem, not a crash
      const parsed = factDefinition.safeParse(raw);
      if (!parsed.success) {
        problems.push({
          key: String((raw as { key?: unknown })?.key ?? '?'),
          reason: parsed.error.issues[0]?.message ?? 'invalid definition',
        });
        continue;
      }
      const definition = parsed.data;
      const taken = byKey.get(definition.key);
      if (taken) {
        problems.push({
          key: definition.key,
          reason:
            taken.source === 'code'
              ? 'key is taken by a code fact'
              : `key is already defined (${taken.source})`,
        });
        continue;
      }
      if (definition.recipe.kind === 'code') {
        problems.push({ key: definition.key, reason: 'code recipes are registered in code' });
        continue;
      }
      const invalid = validateDefinition(definition, args.properties);
      if (invalid) {
        problems.push({ key: definition.key, reason: invalid });
        continue;
      }
      byKey.set(definition.key, { definition, source, version: factVersion(definition) });
    }
  }

  const facts = [...byKey.values()];
  return {
    facts,
    problems,
    get: (key) => byKey.get(key),
    forSubject: (subject, scope = {}) =>
      facts.filter((f) => f.definition.subject === subject && inScope(f.definition, scope)),
    descriptors: () =>
      facts.map(({ definition }) => ({
        name: definition.key,
        label: definition.label,
        type: definition.type,
        description: definition.description,
        enumValues: definition.enumValues,
        subject: definition.subject,
        retired: definition.status === 'retired',
      })),
  };
}
