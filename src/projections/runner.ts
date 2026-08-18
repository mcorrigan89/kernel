// ═══ ProjectionRunner: the poller that folds the log into read models ═══════
//
// Shaped like the OutboxDispatcher (tick for tests/cron, start/stop for
// daemons, a store outage never kills the loop) — but with a stronger
// guarantee the dispatcher can't have: EXACTLY-ONCE folding. Each tick
// processes one batch per projection inside ONE transaction: read the
// checkpoint, run the handlers (writing projection tables with the tx
// client), advance the checkpoint. Crash anywhere and all of it rolls back
// together — the fold can never double-apply and never skip.
//
// A handler error therefore parks the projection at its checkpoint: the
// batch rolls back, onError fires, and the next tick retries the same
// events. A poison event blocks ITS projection (fix the handler, redeploy —
// the checkpoint hasn't moved) but never its siblings: each projection ticks
// in its own transaction.
//
// rebuild(name) is deliberately anticlimactic: truncate the projection's
// tables and reset its checkpoint to 0, atomically; catch-up refolds all of
// history as ordinary ticking. That's the feature the whole design exists
// for — a new read model over years of old events is a deploy, not a
// backfill script.

import type { TransactionRunner } from '../middleware/transaction.js';
import type {
  EventLogSource,
  LoggedEvent,
  Projection,
  ProjectionCheckpointStore,
} from './projection.js';

export interface ProjectionRunnerDeps {
  source: EventLogSource;
  checkpoints: ProjectionCheckpointStore;
  /** the SAME TransactionRunner abstraction commands use — any adapter works */
  runner: TransactionRunner<never>;
  projections: Projection[];
  onError?: (error: unknown, projection: string, event?: LoggedEvent) => void;
}

export interface ProjectionRunnerOptions {
  /** events per projection per tick (default 100) */
  batchSize?: number;
  pollIntervalMs?: number;
}

export class ProjectionRunner {
  private readonly options: Required<ProjectionRunnerOptions>;
  private readonly byName: Map<string, Projection>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(
    private readonly deps: ProjectionRunnerDeps,
    options: ProjectionRunnerOptions = {},
  ) {
    this.options = {
      batchSize: options.batchSize ?? 100,
      pollIntervalMs: options.pollIntervalMs ?? 1_000,
    };
    this.byName = new Map();
    for (const projection of deps.projections) {
      if (this.byName.has(projection.name)) {
        throw new Error(`projection-runner: duplicate projection name '${projection.name}'`);
      }
      this.byName.set(projection.name, projection);
    }
  }

  /** One batch per projection, each in its own transaction. Returns the
   *  total number of events folded (0 = fully caught up). */
  async tick(): Promise<number> {
    let processed = 0;
    for (const projection of this.byName.values()) {
      try {
        processed += await this.tickProjection(projection);
      } catch (error) {
        // rolled back — checkpoint unmoved, next tick retries this batch
        this.deps.onError?.(error, projection.name);
      }
    }
    return processed;
  }

  private async tickProjection(projection: Projection): Promise<number> {
    return await this.deps.runner.run(async (tx) => {
      const from = await this.deps.checkpoints.get(projection.name, tx);
      const events = await this.deps.source.readAfter(from, this.options.batchSize, tx);
      if (events.length === 0) return 0;

      for (const event of events) {
        const entry = projection.handlers.get(event.eventType);
        if (!entry) continue; // not this projection's event — most aren't
        // log rows are structural: schema-form events get verified data
        const data = entry.schema
          ? (entry.schema.parse(event.data) as Record<string, unknown>)
          : event.data;
        await entry.handle(data, event, tx);
      }

      const last = events[events.length - 1]!;
      await this.deps.checkpoints.set(projection.name, last.position, tx);
      return events.length;
    });
  }

  /** Tick until every projection reports 0 — drains catch-up after a
   *  rebuild, and gives cron-style deployments a single call. */
  async catchUp(): Promise<number> {
    let total = 0;
    for (;;) {
      const processed = await this.tick();
      if (processed === 0) return total;
      total += processed;
    }
  }

  /** Truncate the projection's tables and reset its checkpoint to 0 — in
   *  one transaction, so a crash mid-rebuild leaves the old state intact.
   *  Refolding happens through ordinary ticks (or one catchUp() call). */
  async rebuild(name: string): Promise<void> {
    const projection = this.byName.get(name);
    if (!projection) throw new Error(`projection-runner: unknown projection '${name}'`);
    if (!projection.truncate) {
      throw new Error(
        `projection-runner: '${name}' has no truncate() — defineProjection(..., { truncate }) is required for rebuild`,
      );
    }
    await this.deps.runner.run(async (tx) => {
      await projection.truncate!(tx);
      await this.deps.checkpoints.set(name, 0, tx);
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.tick();
      } catch {
        // a source/checkpoint outage must not kill the loop — next tick retries
      }
      if (this.running) this.timer = setTimeout(loop, this.options.pollIntervalMs);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}
