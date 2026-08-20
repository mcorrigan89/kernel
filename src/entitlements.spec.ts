import './actors.js';
import { describe, expect, it } from 'vitest';
import { ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  composeModules,
  createMessageKit,
  defineModule,
  EntitlementMiddleware,
  EntitlementRegistry,
  QueryBus,
  type CallerContext,
} from './index.js';
import { captureEventBus } from './testing/index.js';
import type { IEventBus } from './events/event-bus.js';
import { auditModule } from './audit/index.js';
import { memoryAuditReader } from './audit/reader.js';

const { command } = createMessageKit(z.object({ orgId: z.uuid() }));
const ORG = '00000000-0000-4000-8000-000000000001';

class SendInvoiceCommand extends command({
  name: 'invoices.send',
  module: 'billing',
  permission: 'invoices:write',
  description: 'x',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
}) {}

function ctxWith(permissions: string[], modules = ['billing']): CallerContext {
  return {
    requestId: 'r',
    transport: 'test',
    actor: { type: 'user', userId: 'u1' },
    grants: { modules: new Set(modules), permissions: new Set(permissions) },
    identity: { orgId: ORG },
    hop: 0,
  };
}

describe('EntitlementRegistry — the declaration half', () => {
  it('grants are additive across domains; permissionsFor returns a copy', () => {
    const registry = new EntitlementRegistry();
    registry.declareModule('billing').grant('admin', 'invoices:write');
    registry.declareModule('audit').grant('admin', 'audit:read').grant('viewer', 'audit:read');

    expect([...registry.permissionsFor('admin')].toSorted()).toEqual([
      'audit:read',
      'invoices:write',
    ]);
    registry.permissionsFor('admin').add('stolen:power'); // mutating the copy
    expect(registry.permissionsFor('admin').has('stolen:power')).toBe(false);
    expect(registry.permissionsFor('nobody').size).toBe(0);
    expect(registry.modules).toEqual(['audit', 'billing']);
    expect(registry.roles).toEqual(['admin', 'viewer']);
  });

  it('holdersOf answers the disclosure question; snapshot filters roles', () => {
    const registry = new EntitlementRegistry();
    registry.grant('admin', 'invoices:write').grant('billing-manager', 'invoices:write');
    registry.grant('platform-staff', 'god:mode');

    expect(registry.holdersOf('invoices:write')).toEqual(['admin', 'billing-manager']);
    expect(registry.holdersOf('unknown')).toEqual([]);

    const visible = registry.snapshot({ role: (role) => role !== 'platform-staff' });
    expect(visible.roles.map((r) => r.role)).toEqual(['admin', 'billing-manager']);
  });

  it('crossCheck: unknown references are bugs, unused declarations are drift', () => {
    const catalog = new Catalog();
    catalog.add(SendInvoiceCommand);
    const registry = new EntitlementRegistry();
    registry.declareModule('billing').grant('admin', 'invoices:write', 'legacy:permission');

    const clean = registry.crossCheck(catalog);
    expect(clean.unknownPermissions).toEqual([]);
    expect(clean.unknownModules).toEqual([]);
    expect(clean.unusedPermissions).toEqual(['legacy:permission']); // reported, not thrown

    const empty = new EntitlementRegistry();
    const dirty = empty.crossCheck(catalog);
    expect(dirty.unknownPermissions).toEqual([
      { message: 'invoices.send', permission: 'invoices:write' },
    ]);
    expect(dirty.unknownModules).toEqual([{ message: 'invoices.send', module: 'billing' }]);
  });
});

describe('composeModules — the authority cross-check', () => {
  function buses() {
    const catalog = new Catalog();
    return {
      catalog,
      commandBus: new CommandBus(catalog),
      queryBus: new QueryBus(catalog),
      eventBus: captureEventBus() as IEventBus,
    };
  }

  const billingModule = defineModule('billing', (m) => {
    m.entitlements((registry) =>
      registry.declareModule('billing').grant('admin', 'invoices:write'),
    );
    m.command(SendInvoiceCommand, () => ({
      async handle() {
        return ok({ ok: true });
      },
    }));
  });

  it('a module whose declarations cover its messages composes cleanly', () => {
    const registry = new EntitlementRegistry();
    expect(() =>
      composeModules({ ...buses(), entitlements: registry }, [billingModule]),
    ).not.toThrow();
    expect(registry.holdersOf('invoices:write')).toEqual(['admin']);
  });

  it('a message referencing an undeclared permission STOPS THE BOOT with the typo named', () => {
    class TypoCommand extends command({
      name: 'invoices.void',
      module: 'billing',
      permission: 'invoices:vod', // the typo that would be permanently uncallable
      description: 'x',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
    }) {}
    const typoModule = defineModule('billing', (m) => {
      m.entitlements((registry) => registry.declareModule('billing'));
      m.command(TypoCommand, () => ({
        async handle() {
          return ok({ ok: true });
        },
      }));
    });
    const registry = new EntitlementRegistry();
    expect(() => composeModules({ ...buses(), entitlements: registry }, [typoModule])).toThrow(
      /invoices\.void.*invoices:vod/,
    );
  });

  it('without a registry (or without a catalog) nothing is checked — modules stay portable', () => {
    expect(() => composeModules(buses(), [billingModule])).not.toThrow();
  });

  it('packaged domains declare their own vocabulary — install one and compose still verifies', () => {
    const kit = createMessageKit(z.object({ orgId: z.uuid() }));
    const registry = new EntitlementRegistry();
    const audit = auditModule({ kit, reader: memoryAuditReader() });
    expect(() =>
      composeModules({ ...buses(), entitlements: registry }, [audit.module]),
    ).not.toThrow();
    expect(registry.knowsModule('audit')).toBe(true);
    expect(registry.knowsPermission('audit:read')).toBe(true);
    expect(registry.holdersOf('audit:read')).toEqual([]); // roles are the APP's to grant
  });
});

describe('EntitlementMiddleware — disclosure tiers', () => {
  function denial(
    options?: ConstructorParameters<typeof EntitlementMiddleware>[1],
    modules = ['billing'],
  ) {
    const catalog = new Catalog();
    const bus = new CommandBus(catalog);
    bus.use(new EntitlementMiddleware(catalog, options));
    bus.register(SendInvoiceCommand, () => ({
      async handle() {
        return ok({ ok: true });
      },
    }));
    return bus.send(new SendInvoiceCommand({}), ctxWith([], modules));
  }

  it("default ('requirement'): names the permission, never the roles", async () => {
    const error = (await denial())._unsafeUnwrapErr();
    expect(error.agentGuidance).toContain('invoices:write');
    expect(error.agentGuidance).not.toContain('admin');
  });

  it("'none': the generic denial — nothing learned", async () => {
    const error = (await denial({ disclosure: () => 'none' }))._unsafeUnwrapErr();
    expect(error.agentGuidance).not.toContain('invoices:write');
  });

  it("'holders': names the roles — the ask-an-admin guidance", async () => {
    const registry = new EntitlementRegistry();
    registry.grant('admin', 'invoices:write').grant('billing-manager', 'invoices:write');
    const error = (await denial({ registry, disclosure: () => 'holders' }))._unsafeUnwrapErr();
    expect(error.agentGuidance).toContain('admin, billing-manager');
  });

  it("'holders' without a registry degrades gracefully to 'requirement'", async () => {
    const error = (await denial({ disclosure: () => 'holders' }))._unsafeUnwrapErr();
    expect(error.agentGuidance).toContain('invoices:write');
    expect(error.agentGuidance).not.toContain('roles:');
  });

  it('publicModules: listed modules are enabled for EVERY caller — permission still applies', async () => {
    // the login/signup shape: callers with no grants at all may reach the
    // message's module, but a permission-gated message stays gated
    const denied = (await denial({ publicModules: ['billing'] }, []))._unsafeUnwrapErr();
    expect(denied.code).toBe('kernel.permission_denied'); // past the module gate, caught by the permission one

    const catalog = new Catalog();
    const bus = new CommandBus(catalog);
    bus.use(new EntitlementMiddleware(catalog, { publicModules: ['billing'] }));
    bus.register(SendInvoiceCommand, () => ({
      async handle() {
        return ok({ ok: true });
      },
    }));
    const allowed = await bus.send(new SendInvoiceCommand({}), ctxWith(['invoices:write'], []));
    expect(allowed.isOk()).toBe(true); // no modules granted at all — public carried it
  });

  it('module denials disclose the module name under the default tier', async () => {
    const error = (await denial(undefined, []))._unsafeUnwrapErr();
    expect(error.code).toBe('kernel.module_not_enabled');
    expect(error.agentGuidance).toContain('billing');
  });

  it('the disclosure predicate sees the caller — per-caller policy works', async () => {
    const registry = new EntitlementRegistry();
    registry.grant('admin', 'invoices:write');
    const options: ConstructorParameters<typeof EntitlementMiddleware>[1] = {
      registry,
      disclosure: (ctx) => (ctx.grants.permissions.has('entitlements:read') ? 'holders' : 'none'),
    };
    const catalog = new Catalog();
    const bus = new CommandBus(catalog);
    bus.use(new EntitlementMiddleware(catalog, options));
    bus.register(SendInvoiceCommand, () => ({
      async handle() {
        return ok({ ok: true });
      },
    }));

    const outsider = (await bus.send(new SendInvoiceCommand({}), ctxWith([])))._unsafeUnwrapErr();
    expect(outsider.agentGuidance).not.toContain('invoices:write');

    const staff = (
      await bus.send(new SendInvoiceCommand({}), ctxWith(['entitlements:read']))
    )._unsafeUnwrapErr();
    expect(staff.agentGuidance).toContain('admin');
  });
});
