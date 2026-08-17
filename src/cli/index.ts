#!/usr/bin/env node
// The `kernel` CLI: scaffold the kernel's conventions into an existing repo.
//
//   npx kernel init [--orm memory|prisma|drizzle|pg] [--actors preset|custom]
//                   [--server hono|none] [--demo] [--dir src] [--force]
//   npx kernel add domain <name> [--dir src] [--force]
//
// Templates ship inside this package and are version-locked to it; output is
// guaranteed-compiling against the installed kernel. Existing files are
// never overwritten (skipped and reported) unless --force.

import { parseArgs } from 'node:util';
import { addDomain, initApp, type Actors, type Orm, type ScaffoldReport, type Server } from './scaffold.js';

const HELP = `kernel — scaffold @mcorrigan89/kernel conventions into an existing repo

Usage:
  kernel init [options]           the app shell (composition root, context,
                                  identity, db adapter, logging[, server])
  kernel add domain <name>        a domain slice (entities/, operations/,
                                  reactions/, module.ts, ...), wired into
                                  init.ts via its kernel: markers

Options:
  --dir <path>      target source directory            (default: src)
  --orm <name>      memory | prisma | drizzle | pg     (default: memory)
  --actors <mode>   preset (classic five) | custom     (default: preset)
  --server <name>   hono | none                        (default: none)
  --demo            include the sample widgets domain + a runnable demo
                    scenario (requires --orm memory)
  --force           overwrite existing files (default: skip and report)
  --help            this text

Never touches package.json or tsconfig.json — prints a checklist instead.
Domain names are single lowercase words (e.g. invoices, billing).`;

function pick<T extends string>(value: string, allowed: readonly T[], flag: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${flag} must be one of: ${allowed.join(', ')} (got '${value}')`);
  }
  return value as T;
}

function printReport(report: ScaffoldReport): void {
  for (const file of report.written) console.log(`  + ${file}`);
  for (const file of report.skipped) console.log(`  = ${file} (exists — skipped; --force to overwrite)`);
  for (const note of report.notes) console.log(`  ! ${note}`);
}

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      dir: { type: 'string', default: 'src' },
      orm: { type: 'string', default: 'memory' },
      actors: { type: 'string', default: 'preset' },
      server: { type: 'string', default: 'none' },
      demo: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  const [commandName, ...rest] = positionals;

  if (values.help || !commandName) {
    console.log(HELP);
    process.exit(values.help ? 0 : 1);
  }

  if (commandName === 'init') {
    const report = initApp({
      dir: values.dir,
      orm: pick<Orm>(values.orm, ['memory', 'prisma', 'drizzle', 'pg'], '--orm'),
      actors: pick<Actors>(values.actors, ['preset', 'custom'], '--actors'),
      server: pick<Server>(values.server, ['hono', 'none'], '--server'),
      demo: values.demo,
      force: values.force,
    });
    console.log('kernel init:');
    printReport(report);
  } else if (commandName === 'add' && rest[0] === 'domain' && rest[1]) {
    const report = addDomain({ dir: values.dir, name: rest[1], force: values.force });
    console.log(`kernel add domain ${rest[1]}:`);
    printReport(report);
  } else {
    console.error(`unknown command: ${positionals.join(' ')}\n`);
    console.log(HELP);
    process.exit(1);
  }
} catch (error) {
  console.error(`kernel: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
