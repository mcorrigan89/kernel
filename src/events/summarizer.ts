// ═══ EventSummarizerRegistry: what an event MEANS, in one line ═══════════════
//
// Turns a persisted event into a sentence a person can read — 'Invoice
// INV-0042 sent to Acme Corp' instead of 'invoices.sent'. The design has two
// load-bearing choices:
//
//   · A REGISTRY, not a static map: each domain registers summaries for its
//     OWN events at composition time (m.summaries in a module), so deleting
//     a domain removes its descriptions, and the audit surface never imports
//     a domain to know what its events mean.
//   · Summarizers receive `event.data` ONLY — the same thing the log writer
//     persisted. They physically cannot render `event.transient`, so a
//     secret the audit trail deliberately did not keep can never leak back
//     in through a description.
//
// describe() NEVER throws: a summarizer runs over payloads written possibly
// months ago by a version of the domain that has since changed shape. One
// stale field access must degrade a single row to its event name, not take
// out the page — the audit trail is most valuable exactly when something has
// gone wrong.

export type EventSummarizer = (payload: Record<string, unknown>) => string;

export class EventSummarizerRegistry {
  private readonly byType = new Map<string, EventSummarizer>();

  /** Called by a module at composition time. Last registration for a type wins. */
  register(summarizers: Record<string, EventSummarizer>): this {
    for (const [eventType, summarize] of Object.entries(summarizers)) {
      this.byType.set(eventType, summarize);
    }
    return this;
  }

  /** One line for the row — falling back to the raw event type, never throwing. */
  describe(eventType: string, payload: Record<string, unknown>): string {
    const summarize = this.byType.get(eventType);
    if (!summarize) return eventType;
    try {
      return summarize(payload).trim() || eventType;
    } catch {
      return eventType;
    }
  }

  /** Every event type some registered domain knows how to describe. */
  get known(): string[] {
    return [...this.byType.keys()].toSorted();
  }
}
