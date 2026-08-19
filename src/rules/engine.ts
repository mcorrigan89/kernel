// ═══ AutomationEngine: rules as the fourth derived surface ══════════════════
//
// A wildcard event subscriber that turns declarative rules into governed
// dispatches. What makes this engine different from a generic rules library
// is precisely its kernel coupling:
//
//   · actions are CATALOGED COMMANDS — a rule can only do what the system
//     already exposes, filtered by the same agent/ruleAction flags every
//     other surface derives from (see ruleActions())
//   · every dispatch passes the FULL ONION — entitlements, transaction,
//     logging — as actor {type:'rule', ruleId} with hop+1 and causation, so
//     automations are audited and loop-capped by construction. In the event
//     log, a rule's consequence looks exactly like a person's: who (the
//     rule), why (causation → the triggering event's row), how deep (hop).
//   · chains are one-directional: rules never react to rule-caused events
//     (the hop cap is the backstop for indirect loops)
//
// THE DIVISION OF LABOR — the engine is deliberately blind to three things,
// and each blindness is a seam the app fills:
//
//   what fires?      RuleStore.rulesFor()  — persistence, tenancy scoping,
//                                            trigger matching, enabled state
//   judged by what?  FactResolver.resolve() — the fact vocabulary, resolved
//                                            through the query bus so
//                                            tenancy scoping is inherited
//   acting as whom?  authority()           — the grants + identity a rule's
//                                            dispatches carry
//
// The kernel carries the discipline; the app carries the vocabulary.
//
// Wire it like any subscriber:  m.onAll('automation-engine', (d) => d.engine)

import './actor.js';
import type { CommandBus } from '../bus.js';
import type { Catalog, CatalogEntry } from '../catalog.js';
import { reactionContext, type CallerContext, type Grants } from '../context.js';
import type { EventMeta, IEventHandler } from '../events/event-bus.js';
import type { DomainEventLike } from '../events/event.js';
import type { LoggerLike } from '../middleware/logging.js';
import { evaluate, type ConditionCheck, type Facts } from './conditions.js';
import { ruleDefinition, type RuleAction, type RuleLike } from './rule.js';

export interface RuleStore {
  /** The rules eligible for THIS delivery. The app owns all scoping — which
   *  tenant, which target (org-wide vs per-type vs per-entity ladders),
   *  enabled/disabled state — and the indexing that makes the lookup cheap
   *  (this runs on every delivered event). Return only rules that should be
   *  evaluated; the engine takes the list at face value. */
  rulesFor(event: DomainEventLike, meta: EventMeta): Promise<RuleLike[]>;
}

export interface FactResolver {
  /** The facts this occurrence can be judged by. Resolve THROUGH the query
   *  bus with the provided ctx — that is not a style preference: it is how
   *  fact resolution inherits tenancy scoping, permissions, and logging
   *  instead of re-implementing them against raw tables. Convention:
   *  prefix trigger-payload fields as `event.*`, resolved state by its
   *  domain ('invoice.status'). Return what you can — the evaluator fails
   *  closed on anything missing, so an unresolvable fact can only ever make
   *  a rule NOT fire. */
  resolve(ctx: CallerContext, event: DomainEventLike, meta: EventMeta): Promise<Facts>;
}

/** The fate of one action, as a value. Outcomes are strings, not exceptions,
 *  because an automation's failure is TELEMETRY, not control flow — one
 *  action failing must not stop its siblings, and the evaluation record
 *  needs all of them. The grammar:
 *
 *    'ok'                    dispatched, handler returned Ok
 *    'unknown_command'       the catalog has no such command
 *    'not_rule_actionable'   cataloged, but outside the rules vocabulary
 *    'invalid_input: …'      assembled payload failed the wire schema
 *    'error: <code>'         dispatched, handler returned Err — the code
 *    'crashed'               the dispatch threw (a bug, logged) */
export interface ActionOutcome {
  command: string;
  input: Record<string, unknown>;
  outcome: string;
}

/** One evaluated rule, with its complete working — what onEvaluation
 *  receives. Persist these and "why did/didn't this rule fire at 2:14pm"
 *  becomes a database query: the checks show every fact as it resolved at
 *  the moment of evaluation, the outcomes show what each action did, and
 *  eventLogId ties it all to the triggering event's log row. */
export interface EvaluationRecord {
  rule: RuleLike;
  eventType: string;
  eventLogId?: string | undefined;
  matched: boolean;
  checks: ConditionCheck[];
  dispatched: ActionOutcome[];
}

export interface AutomationEngineDeps {
  commandBus: CommandBus;
  catalog: Catalog;
  store: RuleStore;
  facts: FactResolver;
  /** What the rule acts WITH: typically org-level grants and a system
   *  identity — never a person's. The separation is deliberate: the event
   *  log records the rule as the ACTOR (who did this), while authority only
   *  answers what it MAY do — the same actor-vs-grants split every caller
   *  in the kernel lives by. */
  authority: (
    rule: RuleLike,
    event: DomainEventLike,
  ) => Promise<{ grants: Grants; identity: Record<string, unknown> }>;
  logger: LoggerLike;
  /** Telemetry sink, deliberately OUTSIDE the bus: the record includes
   *  dispatch outcomes that only exist AFTER the dispatches ran, so it
   *  cannot ride their transactions — and a failed telemetry write must
   *  never undo the actions themselves. Best-effort: thrown errors are
   *  logged and swallowed. */
  onEvaluation?: (record: EvaluationRecord) => Promise<void> | void;
  /** A matched fire-once rule completed. Dispatch your own disable command
   *  here WITH the provided ctx, so the disable lands in the event log as a
   *  consequence of the firing (rule actor, causation intact) — a tripwire
   *  that documents itself. */
  onFiredOnce?: (rule: RuleLike, ctx: CallerContext) => Promise<void>;
  /** Defaults merged UNDER each action's input from the trigger event —
   *  e.g. (event) => ({ invoiceId: event.data['invoiceId'] }). This is how
   *  "act on the thing the event is about" works without every rule author
   *  copying ids around; UNDER means an author can still override. */
  inputFromEvent?: (event: DomainEventLike) => Record<string, unknown>;
}

export interface AutomationEngineOptions {
  /** Reaction-chain depth at which the engine stops (default 3). The cap is
   *  a STRUCTURAL guarantee that chains terminate — event → rule → command
   *  → event → rule → … can never run away, even through cycles no one
   *  foresaw. Do not raise it to "fix" a stopped chain; the chain stopping
   *  is the protection working. */
  hopCap?: number;
  /** transport recorded on rule dispatches (default 'automation') */
  transport?: string;
}

/** The action vocabulary: commands a rule may target — agent-exposed and
 *  not excluded via `agent: { ruleAction: false }`. Builder UIs and agent
 *  authoring derive their options from this; the engine ENFORCES the same
 *  predicate again at dispatch (see dispatchAction), so the vocabulary is a
 *  guarantee, not a suggestion.
 *
 *  Why the extra flag exists: "exposed to the agent" and "usable as a rule
 *  action" genuinely differ. An agent fills inputs conversationally at call
 *  time; a rule's inputs are frozen at authoring time — so a command whose
 *  inputs are unknowable in advance (file uploads, human-in-the-loop choices)
 *  is agent-usable but rule-useless, and belongs out of this list. */
export function ruleActions(catalog: Catalog): CatalogEntry[] {
  return catalog.list().filter(isRuleAction);
}

function isRuleAction(entry: CatalogEntry): boolean {
  return (
    entry.kind === 'command' && entry.agent?.expose === true && entry.agent.ruleAction !== false
  );
}

export class AutomationEngine implements IEventHandler {
  private readonly hopCap: number;
  private readonly transport: string;

  constructor(
    private readonly deps: AutomationEngineDeps,
    options: AutomationEngineOptions = {},
  ) {
    this.hopCap = options.hopCap ?? 3;
    this.transport = options.transport ?? 'automation';
  }

  // The lifecycle of one delivered event, in order. Two gates, then a
  // per-rule loop where each rule is judged and (maybe) acts independently —
  // one rule's bad definition or failed action never touches its neighbors.
  async handle(event: DomainEventLike, meta: EventMeta): Promise<void> {
    // (1) the hop gate — BEFORE any I/O, so a runaway chain costs nothing
    //     per extra hop. meta.hop is how deep this event already is in a
    //     reaction chain; at the cap, the chain ends here, structurally.
    if (meta.hop >= this.hopCap) {
      this.deps.logger.warn(
        { eventType: event.eventType, hop: meta.hop },
        'automation hop cap reached — chain stopped',
      );
      return;
    }
    // (2) one-directionality — rules never react to rule-caused events, so
    //     rule → rule cascades are impossible DIRECTLY. (Indirectly — rule
    //     dispatches command, command's event wakes a different rule — is
    //     legitimate and what the hop cap bounds.)
    if (meta.actor.type === 'rule') return;

    // (3) load the eligible rules — all scoping is the store's (tenant,
    //     trigger, target, enabled); an empty list is the common case and
    //     ends the delivery here.
    const rules = await this.deps.store.rulesFor(event, meta);

    for (const rule of rules) {
      try {
        await this.evaluateRule(rule, event, meta);
      } catch (error) {
        // per-rule isolation: a crashing authority()/facts.resolve() (or a
        // bug anywhere in one rule's path) is reported and skips THAT rule —
        // its siblings still get judged
        this.deps.logger.warn({ ruleId: rule.id, err: error }, 'automation rule crashed — skipped');
      }
    }
  }

  private async evaluateRule(
    rule: RuleLike,
    event: DomainEventLike,
    meta: EventMeta,
  ): Promise<void> {
    {
      // (4) parse the stored definition DEFENSIVELY — authoring-time
      //     validity is about the past; this is about now. A rule that no
      //     longer parses is skipped and named, never a crash mid-chain.
      const parsed = ruleDefinition.safeParse(rule.definition);
      if (!parsed.success) {
        this.deps.logger.warn({ ruleId: rule.id }, 'automation rule definition invalid — skipped');
        return;
      }

      // (5) build the rule's caller context: the app says what it acts WITH
      //     (grants + identity); reactionContext supplies the discipline —
      //     hop+1, causation = this event's log row, fresh requestId. From
      //     here on the rule is just another caller on the bus.
      const { grants, identity } = await this.deps.authority(rule, event);
      const ctx = reactionContext({
        meta,
        actor: { type: 'rule', ruleId: rule.id },
        grants,
        identity,
        transport: this.transport,
      });

      // (6) resolve facts + (7) evaluate. The verdict comes back WITH its
      //     working (every check, every resolved value) — kept whether or
      //     not the rule matches, because "why didn't it fire" is asked as
      //     often as "why did it".
      const facts = await this.deps.facts.resolve(ctx, event, meta);
      const evaluation = evaluate(parsed.data.conditions, facts);

      const dispatched: ActionOutcome[] = [];
      if (evaluation.matched) {
        // (8) dispatch each action, collecting outcomes as VALUES — one
        //     failed action never stops its siblings (they are independent
        //     consequences, not a transactionally-linked sequence).
        for (const action of parsed.data.actions) {
          dispatched.push(await this.dispatchAction(ctx, action, event));
        }
        this.deps.logger.info(
          { ruleId: rule.id, rule: rule.name, dispatched: dispatched.length },
          'automation fired',
        );
        // (9) fire-once completion — "fired" means MATCHED, deliberately,
        //     even if every action errored: the tripwire tripped; retrying
        //     a matched-but-failed firing is a human decision, not a loop.
        if (rule.once && this.deps.onFiredOnce) {
          try {
            await this.deps.onFiredOnce(rule, ctx);
          } catch (error) {
            this.deps.logger.warn({ ruleId: rule.id, err: error }, 'fire-once completion failed');
          }
        }
      }

      // (10) telemetry, last and best-effort — it describes what already
      //      happened, so nothing may fail because of it.
      if (this.deps.onEvaluation) {
        try {
          await this.deps.onEvaluation({
            rule,
            eventType: event.eventType,
            eventLogId: meta.eventLogId,
            matched: evaluation.matched,
            checks: evaluation.checks,
            dispatched,
          });
        } catch (error) {
          this.deps.logger.warn(
            { ruleId: rule.id, err: error },
            'automation telemetry write failed',
          );
        }
      }
    }
  }

  // One action's dispatch: a ladder of guards, each producing an outcome
  // string instead of throwing — by the time send() is called, everything
  // knowable in advance has been checked, and what remains (the handler's
  // own business verdict) comes back as a Result like any dispatch.
  private async dispatchAction(
    ctx: CallerContext,
    action: RuleAction,
    event: DomainEventLike,
  ): Promise<ActionOutcome> {
    // assemble the payload in layers — event defaults UNDER the authored
    // input (authors may override); identity is NOT here: the bus injects
    // it from ctx, which is why a rule can never act across tenants no
    // matter what its stored document claims
    let input: Record<string, unknown>;
    try {
      input = { ...this.deps.inputFromEvent?.(event), ...action.input };
    } catch (error) {
      this.deps.logger.warn({ err: error, command: action.command }, 'inputFromEvent crashed');
      return { command: action.command, input: action.input, outcome: 'crashed' };
    }
    const base = { command: action.command, input };

    const entry = this.deps.catalog.get(action.command);
    if (!entry || entry.kind !== 'command') return { ...base, outcome: 'unknown_command' };
    // enforcement, not just vocabulary: ruleActions() filters what authoring
    // OFFERS; this guard is what dispatch PERMITS. They use one predicate,
    // so a rule authored around the filter — or one targeting a command
    // whose flags changed since authoring — still can't fire it.
    if (!isRuleAction(entry)) return { ...base, outcome: 'not_rule_actionable' };

    // pre-validate against the wire schema for a PRECISE outcome — the bus
    // would reject malformed input anyway, but 'invalid_input: <issue>' in
    // the evaluation record beats a generic dispatch error when someone
    // asks why an automation did nothing
    const wire = entry.input.safeParse(input);
    if (!wire.success) {
      return {
        ...base,
        outcome: `invalid_input: ${wire.error.issues[0]?.message ?? 'schema mismatch'}`,
      };
    }

    try {
      const Ctor = entry.ctor as unknown as new (
        input: unknown,
      ) => Parameters<CommandBus['send']>[0];
      const result = (await this.deps.commandBus.send(new Ctor(wire.data), ctx)) as {
        isErr(): boolean;
        error?: { code?: string };
      };
      return {
        ...base,
        outcome: result.isErr() ? `error: ${result.error?.code ?? 'unknown'}` : 'ok',
      };
    } catch (error) {
      // a THROW here is a bug (business failures come back as Err values) —
      // recorded as its own outcome so the telemetry distinguishes "the
      // handler refused" from "something is broken"
      this.deps.logger.warn({ err: error, command: action.command }, 'automation action crashed');
      return { ...base, outcome: 'crashed' };
    }
  }
}
