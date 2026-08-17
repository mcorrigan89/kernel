// The scaffolder's pure(ish) core — file planning, copying with rename,
// marker insertion. The CLI entry (index.ts) parses flags and prints; this
// module does the work and returns a report, so it's testable without
// spawning processes.
//
// Ground rules the whole tool obeys:
//   · NEVER overwrite an existing file (skip + report; --force to override)
//   · NEVER edit package.json or tsconfig.json — check and print a checklist
//   · templates are real compiling TS shipped in the package; generation is
//     copy + identifier rename, so output is version-locked to this kernel

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { domainNames, renameFromWidgets } from './naming.js';

export type Orm = 'memory' | 'prisma' | 'drizzle' | 'pg';
export type Actors = 'preset' | 'custom';
export type Server = 'hono' | 'none';

export interface ScaffoldReport {
  written: string[];
  skipped: string[];
  notes: string[];
}

/** templates/src, resolved relative to this module — works from dist/cli/
 *  (installed package) and src/cli/ (tests) alike. */
export function templatesRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../templates/src');
}

function writeFile(dest: string, content: string, force: boolean, report: ScaffoldReport): void {
  if (fs.existsSync(dest) && !force) {
    report.skipped.push(dest);
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content);
  report.written.push(dest);
}

function copyTemplate(
  rel: string,
  destRel: string,
  dir: string,
  force: boolean,
  report: ScaffoldReport,
  transform?: (content: string) => string,
): void {
  const content = fs.readFileSync(path.join(templatesRoot(), rel), 'utf8');
  writeFile(path.join(dir, destRel), transform ? transform(content) : content, force, report);
}

export interface InitOptions {
  /** target source directory, e.g. <app>/src */
  dir: string;
  orm: Orm;
  actors: Actors;
  server: Server;
  demo: boolean;
  force: boolean;
}

export function initApp(options: InitOptions): ScaffoldReport {
  const report: ScaffoldReport = { written: [], skipped: [], notes: [] };
  const { dir, force } = options;

  if (options.demo && options.orm !== 'memory') {
    throw new Error('--demo runs on the in-memory db; drop --demo or use --orm memory');
  }

  copyTemplate('deps.ts', 'deps.ts', dir, force, report);
  copyTemplate('messages.ts', 'messages.ts', dir, force, report);
  copyTemplate('context.ts', 'context.ts', dir, force, report);
  copyTemplate('logging.ts', 'logging.ts', dir, force, report);
  copyTemplate(
    options.actors === 'custom' ? 'identity-custom.ts' : 'identity.ts',
    'identity.ts',
    dir,
    force,
    report,
  );
  copyTemplate(options.orm === 'memory' ? 'db.ts' : `db-${options.orm}.ts`, 'db.ts', dir, force, report);
  copyTemplate('init.ts', 'init.ts', dir, force, report, (content) =>
    // without the demo domain, strip the sample wiring — the markers stay
    options.demo ? content : content.split('\n').filter((line) => !line.includes('widgets')).join('\n'),
  );
  if (options.server === 'hono') copyTemplate('server.ts', 'server.ts', dir, force, report);
  if (options.demo) {
    copyTemplate('index.ts', 'index.ts', dir, force, report);
    copyDomainTree('widgets', options.orm, dir, force, report);
  }

  checkProject(options, report);
  return report;
}

export interface AddDomainOptions {
  dir: string;
  name: string;
  force: boolean;
}

export function addDomain(options: AddDomainOptions): ScaffoldReport {
  const report: ScaffoldReport = { written: [], skipped: [], notes: [] };
  const names = domainNames(options.name);

  copyDomainTree(names.plural, detectOrm(options.dir), options.dir, options.force, report);
  wireIntoInit(options.dir, names.plural, report);
  return report;
}

/** Read the `// kernel:orm=<name>` marker the db templates carry, so the
 *  right repository flavor is generated without an --orm flag on add. */
function detectOrm(dir: string): Orm {
  const dbPath = path.join(dir, 'db.ts');
  if (!fs.existsSync(dbPath)) return 'memory';
  const match = fs.readFileSync(dbPath, 'utf8').match(/kernel:orm=(\w+)/);
  return match && ['memory', 'prisma', 'drizzle', 'pg'].includes(match[1]!)
    ? (match[1] as Orm)
    : 'memory';
}

function copyDomainTree(
  domain: string,
  orm: Orm,
  dir: string,
  force: boolean,
  report: ScaffoldReport,
): void {
  const names = domainNames(domain);
  const rename = (text: string) => renameFromWidgets(text, names);
  const sourceRoot = path.join(templatesRoot(), 'domains/widgets');
  const destRoot = path.join(dir, 'domains', names.plural);

  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = path.relative(sourceRoot, full);
      // repository has two flavors; exactly one becomes repository.ts
      if (rel === 'repository.ts' && orm !== 'memory') continue;
      const destRel = rename(rel === 'repository-orm.ts' ? 'repository.ts' : rel);
      if (rel === 'repository-orm.ts' && orm === 'memory') continue;
      writeFile(path.join(destRoot, destRel), rename(fs.readFileSync(full, 'utf8')), force, report);
    }
  };
  walk(sourceRoot);
}

/** Insert the module into init.ts via its markers; fall back to printed
 *  instructions when the markers are gone. Never guesses at AST surgery. */
function wireIntoInit(dir: string, domain: string, report: ScaffoldReport): void {
  const importLine = `import { ${domain}Module } from './domains/${domain}/module.js';`;
  const composeLine = `  ${domain}Module,`;
  const initPath = path.join(dir, 'init.ts');

  if (!fs.existsSync(initPath)) {
    report.notes.push(`no ${initPath} — wire the module yourself:\n  ${importLine}\n  ${composeLine.trim()} (in composeModules)`);
    return;
  }
  const source = fs.readFileSync(initPath, 'utf8');
  if (source.includes(importLine)) {
    report.notes.push(`${domain}Module already wired in init.ts`);
    return;
  }
  const lines = source.split('\n');
  const importAt = lines.findIndex((line) => line.includes('kernel:module-imports'));
  const composeAt = lines.findIndex((line) => line.includes('kernel:modules'));
  if (importAt === -1 || composeAt === -1) {
    report.notes.push(
      `init.ts is missing its kernel: markers — wire the module yourself:\n  ${importLine}\n  ${composeLine.trim()} (in the composeModules list)`,
    );
    return;
  }
  lines.splice(composeAt + 1, 0, composeLine);
  lines.splice(importAt + 1, 0, importLine);
  fs.writeFileSync(initPath, lines.join('\n'));
  report.notes.push(`wired ${domain}Module into init.ts`);
}

/** Non-mutating project checks — the printed checklist. */
function checkProject(options: InitOptions, report: ScaffoldReport): void {
  const projectRoot = path.dirname(path.resolve(options.dir));
  const packagePath = path.join(projectRoot, 'package.json');
  if (!fs.existsSync(packagePath)) {
    report.notes.push(`no package.json at ${projectRoot} — is --dir pointing at <app>/src?`);
    return;
  }
  const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    type?: string;
  };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const missing = ['@mcorrigan89/kernel', 'zod', 'neverthrow'].filter((d) => !deps[d]);
  if (options.server === 'hono') {
    missing.push(...['hono', '@hono/node-server'].filter((d) => !deps[d]));
  }
  if (missing.length > 0) report.notes.push(`install missing deps: pnpm add ${missing.join(' ')}`);
  if (pkg.type !== 'module') report.notes.push(`set "type": "module" in package.json (the scaffold is ESM)`);
  if (!fs.existsSync(path.join(projectRoot, 'tsconfig.json'))) {
    report.notes.push(`no tsconfig.json — the scaffold expects "module": "nodenext" and "strict": true`);
  }
}
