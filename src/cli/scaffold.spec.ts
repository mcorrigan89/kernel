import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { domainNames, renameFromWidgets, validateDomainName } from './naming.js';
import { addDomain, initApp } from './scaffold.js';

let dir: string;
beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-scaffold-')), 'src');
});
afterEach(() => {
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

const read = (rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
const exists = (rel: string) => fs.existsSync(path.join(dir, rel));

describe('naming', () => {
  it('derives the four forms and rejects non-words', () => {
    expect(domainNames('invoices')).toEqual({
      plural: 'invoices',
      singular: 'invoice',
      pascalPlural: 'Invoices',
      pascalSingular: 'Invoice',
    });
    expect(domainNames('billing').singular).toBe('billing'); // no naive de-pluralizing of short/ing words
    expect(() => validateDomainName('purchase-orders')).toThrow(/single lowercase word/);
    expect(() => validateDomainName('Invoices')).toThrow(/single lowercase word/);
  });

  it('renames longest-token-first so widgets never corrupts widget', () => {
    const out = renameFromWidgets(
      `import { widgetsModule } from './domains/widgets/module.js'; new Widget(); 'widgets.create'; saveWidget(widget)`,
      domainNames('invoices'),
    );
    expect(out).toBe(
      `import { invoicesModule } from './domains/invoices/module.js'; new Invoice(); 'invoices.create'; saveInvoice(invoice)`,
    );
  });
});

describe('kernel init', () => {
  it('writes the app shell; non-demo init has no widgets references', () => {
    const report = initApp({ dir, orm: 'memory', actors: 'preset', server: 'none', demo: false, force: false });
    for (const file of ['deps.ts', 'messages.ts', 'context.ts', 'identity.ts', 'db.ts', 'logging.ts', 'init.ts']) {
      expect(exists(file), file).toBe(true);
    }
    expect(exists('server.ts')).toBe(false);
    expect(exists('index.ts')).toBe(false);
    expect(read('init.ts')).not.toContain('widgets');
    expect(read('init.ts')).toContain('kernel:module-imports'); // markers survive the strip
    expect(read('init.ts')).toContain('kernel:modules');
    expect(report.written.length).toBeGreaterThanOrEqual(7);
  });

  it('--demo includes the sample domain and scenario; --server hono the transport', () => {
    initApp({ dir, orm: 'memory', actors: 'preset', server: 'hono', demo: true, force: false });
    expect(exists('server.ts')).toBe(true);
    expect(exists('index.ts')).toBe(true);
    expect(exists('domains/widgets/module.ts')).toBe(true);
    expect(exists('domains/widgets/operations/create-widget.ts')).toBe(true);
    expect(read('init.ts')).toContain('widgetsModule');
  });

  it('--demo with a real orm refuses; orm/actors variants land as db.ts/identity.ts', () => {
    expect(() =>
      initApp({ dir, orm: 'pg', actors: 'preset', server: 'none', demo: true, force: false }),
    ).toThrow(/in-memory/);
    initApp({ dir, orm: 'pg', actors: 'custom', server: 'none', demo: false, force: false });
    expect(read('db.ts')).toContain('kernel:orm=pg');
    expect(read('identity.ts')).toContain(`declare module '@mcorrigan89/kernel/registry'`);
  });

  it('never overwrites without --force', () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'db.ts'), '// mine');
    const report = initApp({ dir, orm: 'memory', actors: 'preset', server: 'none', demo: false, force: false });
    expect(read('db.ts')).toBe('// mine');
    expect(report.skipped).toContainEqual(expect.stringContaining('db.ts'));
  });
});

describe('kernel add domain', () => {
  it('renames the whole tree and wires init.ts via its markers', () => {
    initApp({ dir, orm: 'memory', actors: 'preset', server: 'none', demo: false, force: false });
    const report = addDomain({ dir, name: 'invoices', force: false });

    expect(exists('domains/invoices/module.ts')).toBe(true);
    expect(exists('domains/invoices/entities/invoice.ts')).toBe(true);
    expect(exists('domains/invoices/operations/create-invoice.ts')).toBe(true);
    expect(exists('domains/invoices/reactions/invoice-auditor.ts')).toBe(true);
    expect(exists('domains/invoices/repository-orm.ts')).toBe(false); // one flavor only

    const moduleSource = read('domains/invoices/module.ts');
    expect(moduleSource).toContain(`defineModule<AppDeps>('invoices'`);
    expect(moduleSource).toContain('CreateInvoiceCommand');
    expect(moduleSource).not.toContain('idget'); // no Widget/widget survivors

    const init = read('init.ts');
    expect(init).toContain(`import { invoicesModule } from './domains/invoices/module.js';`);
    expect(init).toMatch(/kernel:modules.*\n\s+invoicesModule,/);
    expect(report.notes).toContainEqual(expect.stringContaining('wired invoicesModule'));
  });

  it('a pg app gets the ORM repository flavor, detected from db.ts', () => {
    initApp({ dir, orm: 'pg', actors: 'preset', server: 'none', demo: false, force: false });
    addDomain({ dir, name: 'invoices', force: false });
    expect(read('domains/invoices/repository.ts')).toContain('TODO: implement saveInvoice with your ORM');
  });

  it('re-adding skips files and does not duplicate the wiring', () => {
    initApp({ dir, orm: 'memory', actors: 'preset', server: 'none', demo: false, force: false });
    addDomain({ dir, name: 'invoices', force: false });
    const before = read('init.ts');
    const report = addDomain({ dir, name: 'invoices', force: false });
    expect(read('init.ts')).toBe(before);
    expect(report.written).toEqual([]);
    expect(report.notes).toContainEqual(expect.stringContaining('already wired'));
  });

  it('markers gone → printed instructions, file untouched', () => {
    initApp({ dir, orm: 'memory', actors: 'preset', server: 'none', demo: false, force: false });
    const stripped = read('init.ts').split('\n').filter((l) => !l.includes('kernel:')).join('\n');
    fs.writeFileSync(path.join(dir, 'init.ts'), stripped);
    const report = addDomain({ dir, name: 'invoices', force: false });
    expect(read('init.ts')).toBe(stripped);
    expect(report.notes).toContainEqual(expect.stringContaining('missing its kernel: markers'));
  });
});
