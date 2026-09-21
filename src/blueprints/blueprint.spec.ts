import '../actors.js';
import { describe, expect, it } from 'vitest';
import { err, ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  DomainError,
  QueryBus,
  createMessageKit,
  type CallerContext,
} from '../index.js';
import { readCurrent } from './current.js';
import {
  blueprintSchema,
  blueprintVersion,
  referencesOf,
  sectionSchema,
  type Blueprint,
} from './document.js';
import { compilePrompt } from './prompt.js';
import { genericDescribe, renderBlueprint } from './render.js';
import { SurfaceRegistry } from './surface.js';

// ── the billing fixture: settings (org, whole document) and reminders (per
// plan, a keyed list with an app describe) ──────────────────────────────────

const kit = createMessageKit(z.object({ orgId: z.uuid() }));
const settings = z.object({ currency: z.string(), netDays: z.int() });
const reminder = z.object({
  name: z.string(),
  afterDays: z.int(),
  channel: z.enum(['email', 'sms']).default('email'),
});
const reminders = z.array(reminder);

class SettingsQuery extends kit.query({
  name: 'billing.settings',
  module: 'billing',
  description: 'x',
  input: z.object({}),
  output: settings,
}) {}
class SaveSettingsCommand extends kit.command({
  name: 'billing.save_settings',
  module: 'billing',
  description: 'x',
  input: settings,
  output: settings,
}) {}
class PlansQuery extends kit.query({
  name: 'billing.plans',
  module: 'billing',
  description: 'x',
  input: z.object({}),
  output: z.array(z.object({ name: z.string(), reminders })),
}) {}
class SaveRemindersCommand extends kit.command({
  name: 'billing.save_reminders',
  module: 'billing',
  description: 'x',
  input: z.object({ plan: z.string(), reminders }),
  output: reminders,
}) {}

function registry() {
  return new SurfaceRegistry()
    .declare({
      key: 'settings',
      scope: 'org',
      title: 'Billing settings',
      read: SettingsQuery,
      write: SaveSettingsCommand,
      schema: settings,
      select: (out) => out as z.output<typeof settings>,
      hint: 'Currency and default payment terms.',
      testable: false,
    })
    .declare({
      key: 'reminders',
      scope: 'plan',
      title: 'Reminders',
      read: PlansQuery,
      write: SaveRemindersCommand,
      schema: reminders,
      select: (out, scope) =>
        (out as { name: string; reminders: z.output<typeof reminders> }[]).find(
          (p) => p.name === scope.plan,
        )?.reminders,
      keyOf: (item) => (item as { name: string }).name,
      dependsOn: ['settings'],
      hint: 'Reminders sent N days after the due date, by email or SMS.',
      describe: (doc, ctx) =>
        doc
          .map(
            (r) =>
              `- **${r.name}**: ${r.afterDays} days after due, by ${r.channel} (${ctx.label('reminders', r.name)})`,
          )
          .join('\n'),
      evaluator: (doc, facts) =>
        doc.filter((r) => r.afterDays <= Number(facts['daysOverdue'])).map((r) => r.name),
    })
    .declare({
      key: 'labels',
      scope: 'plan',
      read: PlansQuery,
      write: SaveRemindersCommand,
      schema: z.object({ display: z.string(), color: z.string().optional() }),
      select: () => undefined,
      hint: 'How the plan is shown.',
      testable: false,
    });
}

const planDoc: Blueprint = {
  scope: { plan: 'Pro' },
  reminders: [
    { name: 'gentle', afterDays: 3, channel: 'email' },
    { $ref: 'reminders', from: { plan: 'Basic' }, item: 'final notice' },
  ],
  labels: { $copy: 'labels', from: { plan: 'Basic' } },
  examples: [
    { name: 'a week overdue', facts: { daysOverdue: 7 }, expect: { reminders: ['gentle'] } },
  ],
  assumptions: ['“a few days” read as 3'],
};

describe('the derived document', () => {
  it('builds a schema per scope from the surfaces: sections, refs, copies, examples, assumptions', () => {
    const schema = blueprintSchema(registry(), 'plan');
    const parsed = schema.safeParse(planDoc);
    expect(parsed.success, JSON.stringify(parsed.error)).toBe(true);
    // a section of another scope is unknown here
    expect(
      schema.safeParse({ ...planDoc, settings: { currency: 'USD', netDays: 30 } }).success,
    ).toBe(false);
    // an item that fits neither the element nor a ref is refused
    expect(schema.safeParse({ ...planDoc, reminders: [{ nope: true }] }).success).toBe(false);
    // defaults apply through the element schema
    const out = schema.parse({ scope: { plan: 'x' }, reminders: [{ name: 'n', afterDays: 1 }] });
    expect((out as unknown as { reminders: { channel: string }[] }).reminders[0]?.channel).toBe(
      'email',
    );
    expect(out.examples).toEqual([]);
  });

  it('a whole-document surface admits the document, a ref, or a copy — nothing else', () => {
    const s = sectionSchema(registry().get('settings')!);
    expect(s.safeParse({ currency: 'USD', netDays: 30 }).success).toBe(true);
    expect(s.safeParse({ $ref: 'settings' }).success).toBe(true);
    expect(s.safeParse({ $copy: 'settings', from: { org: 'x' } }).success).toBe(true);
    expect(s.safeParse([{ currency: 'USD', netDays: 30 }]).success).toBe(false);
  });

  it('versions hash the sections only; references are enumerated with their paths', () => {
    const r = registry();
    const v = blueprintVersion(r, planDoc);
    expect(v).toMatch(/^[0-9a-f]{16}$/);
    expect(blueprintVersion(r, { ...planDoc, assumptions: [], examples: [] })).toBe(v);
    expect(blueprintVersion(r, { ...planDoc, reminders: [] })).not.toBe(v);
    expect(referencesOf(planDoc).map((x) => x.path)).toEqual(['reminders[1]', 'labels']);
  });
});

describe('render — a blueprint as a spec', () => {
  it('is deterministic, in dependency order, with app prose where declared and a generic listing otherwise', () => {
    const r = registry();
    const options = {
      scopeName: 'plan',
      title: 'Pro plan',
      intro: 'What the Pro plan does.',
      label: (_s: string, key: string) => key.toUpperCase(),
      scopeLabel: (scope: Record<string, string>) => `the ${scope.plan} plan`,
    };
    const text = renderBlueprint(r, planDoc, options);
    expect(text).toBe(
      [
        '# Pro plan',
        '',
        'What the Pro plan does.',
        '',
        '## Reminders',
        '',
        '- Uses “FINAL NOTICE” from the Basic plan.',
        '',
        '- **gentle**: 3 days after due, by email (GENTLE)',
        '',
        '## labels',
        '',
        'Based on the Basic plan’s labels.',
        '',
        '## Examples',
        '',
        '- **a week overdue** — given daysOverdue = 7; expect reminders: ["gentle"].',
        '',
        '## Assumptions',
        '',
        '- “a few days” read as 3',
        '',
      ].join('\n'),
    );
    expect(renderBlueprint(r, planDoc, options)).toBe(text);
  });

  it('a missing section says so; the generic fallback lists items by key and objects by field', () => {
    const r = registry();
    const text = renderBlueprint(
      r,
      {
        scope: { plan: 'x' },
        labels: { display: 'Pro', color: 'gold' },
        examples: [],
        assumptions: [],
      },
      { scopeName: 'plan', title: 't' },
    );
    expect(text).toContain('## Reminders\n\n_Not configured._');
    expect(text).toContain('## labels\n\n- display: Pro\n- color: gold');
    expect(genericDescribe([{ name: 'a', x: 1 }, { name: 'b' }], r.get('reminders')!)).toBe(
      '- **a** — x: 1\n- **b**',
    );
    expect(genericDescribe([], r.get('reminders')!)).toBe('_None._');
  });
});

describe('the compile prompt', () => {
  it('carries every surface hint of the scope and the derived schema', () => {
    const p = compilePrompt(registry(), 'plan');
    expect(p).toContain(
      '- reminders (Reminders): Reminders sent N days after the due date, by email or SMS.',
    );
    expect(p).toContain('- labels: How the plan is shown.');
    expect(p).not.toContain('Currency and default payment terms');
    expect(p).toContain('"assumptions"');
    expect(p).toContain('$ref');
  });
});

describe('readCurrent — live config as a blueprint', () => {
  class Nope extends DomainError {
    readonly code = 'x';
    readonly kind = 'not_found' as const;
    readonly userMessage = 'nope';
  }
  it('reads each surface through the query bus as the caller, once per distinct read, and names failures', async () => {
    const catalog = new Catalog();
    const queryBus = new QueryBus(catalog);
    const commandBus = new CommandBus(catalog);
    let planReads = 0;
    queryBus.register(PlansQuery, () => ({
      handle: async () => {
        planReads += 1;
        return ok([
          { name: 'Pro', reminders: [{ name: 'gentle', afterDays: 3, channel: 'email' }] },
        ]);
      },
    }));
    queryBus.register(SettingsQuery, () => ({ handle: async () => err(new Nope('no settings')) }));
    commandBus.register(SaveSettingsCommand, () => ({ handle: async () => ok({} as never) }));
    commandBus.register(SaveRemindersCommand, () => ({ handle: async () => ok([]) }));
    const ctx: CallerContext = {
      requestId: 'r',
      transport: 'test',
      actor: { type: 'user', userId: 'u' },
      grants: { modules: new Set(), permissions: new Set() },
      identity: { orgId: '00000000-0000-4000-8000-000000000001' },
      hop: 0,
    };
    const r = registry();
    const plan = await readCurrent(r, queryBus, ctx, 'plan', { plan: 'Pro' });
    expect(plan.document).toEqual({
      scope: { plan: 'Pro' },
      examples: [],
      assumptions: [],
      reminders: [{ name: 'gentle', afterDays: 3, channel: 'email' }],
    });
    expect(plan.failures).toEqual([]);
    expect(planReads).toBe(1); // reminders and labels share one read
    const org = await readCurrent(r, queryBus, ctx, 'org', {});
    expect(org.document.settings).toBeUndefined();
    expect(org.failures).toEqual([{ surface: 'settings', error: 'no settings' }]);
  });
});
