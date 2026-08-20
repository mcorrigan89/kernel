// ═══ createMessageKit: where a message becomes self-describing ═══════════════
//
// A message class carries everything the system will ever need to know about
// an operation — as STATICS (read by the catalog at registration) and as an
// instance payload (read by handlers at dispatch). The class is
// simultaneously: the envelope handlers receive, the bus routing key, the
// catalog entry, and the type that carries the result through send().
//
// Ergonomics this kit owns so app code doesn't:
//
// DERIVED RESULTS — the handler/send() result type is
// Result<z.output<output>, DomainError>, inferred from the `output` schema.
// One source of truth: the documented wire shape IS the compile-time
// contract, so tool glossaries / OpenAPI / handler returns cannot disagree.
//
// IDENTITY INJECTION — the kit is created ONCE with your app's identity
// schema (e.g. { organizationId, byUserId } — whatever your scoping is).
// Wire `input` schemas never mention those fields; callers construct
// messages from wire input alone; the BUS merges ctx.identity into the
// payload after validation. Handlers see input + identity as one payload;
// forgetting to thread identity is structurally impossible, and a caller
// supplying identity fields in input is structurally ignored (the merge
// overwrites them from ctx — identity is never caller-supplied).
//
// PHANTOM RESULT TYPES — `_result` is compile-time only: it exists so
// send() infers exact types with zero casting at call sites.

import type { z } from 'zod';
import type { Result } from 'neverthrow';
import type { DomainError } from './domain/error.js';

export interface AgentExposure {
  /** opt-in: omit and the message is invisible to agent surfaces */
  expose: boolean;
  /** false = keep an exposed command OUT of automation action vocabularies —
   *  for commands whose inputs are unknowable at rule-authoring time */
  ruleAction?: boolean;
}

export interface MessageDef<TInput extends z.ZodType, TOutput extends z.ZodType> {
  /** stable dotted id, e.g. 'invoices.send' — bus routing key + tool-name root */
  name: string;
  /** entitlement key: which feature area/module this operation belongs to */
  module: string;
  /** written for the LLM — when to call it, not just what it does */
  description: string;
  /** the WIRE input schema — identity-free; .describe() fields reach agent tools */
  input: TInput;
  /** the success-value schema: derives the Result type AND documents results
   *  (field .describe()s → tool glossaries / MCP outputSchema) */
  output: TOutput;
  /** role permission required of ANY caller (UI, agent, automation) */
  permission?: string;
  agent?: AgentExposure;
  /** identity keys this message REQUIRES at dispatch. The kit's identity
   *  fields are optional (some messages run before identity exists — login);
   *  listing keys here makes them non-optional in the handler's payload type
   *  AND makes the bus reject a dispatch whose ctx lacks one
   *  (kernel.missing_identity) — a mis-built ctx fails loudly instead of
   *  handing handlers undefined. */
  identity?: readonly string[];
}

export interface ICommand<TResult = unknown> {
  readonly messageKind: 'command';
  readonly messageName: string;
  readonly payload: unknown;
  readonly _result?: TResult;
}

export interface IQuery<TResult = unknown> {
  readonly messageKind: 'query';
  readonly messageName: string;
  readonly payload: unknown;
  readonly _result?: TResult;
}

export type Message<TResult = unknown> = ICommand<TResult> | IQuery<TResult>;

/** The static side of a defined message class — what the catalog stores. */
export interface MessageClass {
  readonly messageKind: 'command' | 'query';
  readonly messageName: string;
  readonly module: string;
  readonly description: string;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
  readonly permission?: string | undefined;
  readonly agent?: AgentExposure | undefined;
  readonly identityRequired?: readonly string[] | undefined;
  new (input: never): Message;
}

export type ResultOf<TOutput extends z.ZodType> = Result<z.output<TOutput>, DomainError>;

/** A message instance as HANDLERS see it: wire input + identity, one payload. */
export interface MessageInstance<
  TKind extends 'command' | 'query',
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
  TIdentity,
> {
  readonly messageKind: TKind;
  readonly messageName: string;
  /** wire input at construction; input + identity once dispatched (i.e. by
   *  the time any handler sees it — the bus stamps the identity half) */
  readonly payload: z.output<TInput> & TIdentity;
  readonly _result?: ResultOf<TOutput>;
}

/** A defined message class: statics for the catalog + a constructor taking
 *  the WIRE input only. */
export interface DefinedMessage<
  TKind extends 'command' | 'query',
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
  TIdentity,
> {
  readonly messageKind: TKind;
  readonly messageName: string;
  readonly module: string;
  readonly description: string;
  readonly input: TInput;
  readonly output: TOutput;
  readonly permission?: string | undefined;
  readonly agent?: AgentExposure | undefined;
  readonly identitySchema: z.ZodType;
  /** constructed from WIRE input (z.input): defaulted/coerced fields are
   *  optional here — the bus's dispatch-time parse applies them. payload is
   *  the parsed z.output side, so handlers see defaults filled in. */
  new (input: z.input<TInput>): MessageInstance<TKind, TInput, TOutput, TIdentity>;
}

/** the identity type with the listed keys made non-optional — what handlers
 *  see when a message declares `identity: ['scopeId']` */
export type WithRequiredIdentity<TIdentity, K extends PropertyKey> = TIdentity & {
  [P in K & keyof TIdentity]-?: NonNullable<TIdentity[P]>;
};

export interface MessageKit<TIdentity> {
  command<
    TInput extends z.ZodType,
    TOutput extends z.ZodType,
    const TReq extends readonly (keyof TIdentity & string)[] = [],
  >(
    def: MessageDef<TInput, TOutput> & { identity?: TReq },
  ): DefinedMessage<'command', TInput, TOutput, WithRequiredIdentity<TIdentity, TReq[number]>>;
  query<
    TInput extends z.ZodType,
    TOutput extends z.ZodType,
    const TReq extends readonly (keyof TIdentity & string)[] = [],
  >(
    def: MessageDef<TInput, TOutput> & { identity?: TReq },
  ): DefinedMessage<'query', TInput, TOutput, WithRequiredIdentity<TIdentity, TReq[number]>>;
  identitySchema: z.ZodType;
}

/**
 * Create the app's command/query definers, bound to its identity schema:
 *
 *   const { command, query } = createMessageKit(
 *     z.object({ organizationId: z.uuid(), byUserId: z.uuid() }),
 *   );
 *
 *   export class SendInvoiceCommand extends command({
 *     name: 'invoices.send', module: 'billing', description: '…',
 *     input: sendInvoiceInput, output: invoiceDTO,
 *     permission: 'invoices:write', agent: { expose: true },
 *   }) {}
 *
 * Handlers receive payload typed `z.output<input> & z.output<identity>`;
 * callers construct with the wire input alone — the identity half is merged
 * from ctx by the bus, and exists on the instance only after dispatch.
 */
export function createMessageKit<TIdSchema extends z.ZodType>(
  identitySchema: TIdSchema,
): MessageKit<z.output<TIdSchema>> {
  type TIdentity = z.output<TIdSchema>;

  function define(kind: 'command' | 'query', def: MessageDef<z.ZodType, z.ZodType>) {
    return class {
      static readonly messageKind = kind;
      static readonly messageName = def.name;
      static readonly module = def.module;
      static readonly description = def.description;
      static readonly input = def.input;
      static readonly output = def.output;
      static readonly permission = def.permission;
      static readonly agent = def.agent;
      static readonly identitySchema = identitySchema;
      static readonly identityRequired = def.identity ?? [];

      readonly messageKind = kind;
      readonly messageName = def.name;
      readonly payload: unknown;

      constructor(input: unknown) {
        // the identity half is stamped by the bus pre-dispatch — see bus.ts
        this.payload = input;
      }
    };
  }

  return {
    command: (def) => define('command', def) as never,
    query: (def) => define('query', def) as never,
    identitySchema,
  } as MessageKit<TIdentity>;
}
