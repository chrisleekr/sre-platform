import type { ZodType } from 'zod';
import type { IDataSourceConnector } from '@sre/connectors';

/**
 * The outcome of running a triage tool: data, or an error. A tool the tenant cannot serve is not
 * bound at all, so absence from the tool surface — not a result value — expresses it. An
 * empty store is therefore DATA (an empty list, an unmapped blast radius), never a
 * distinct "nothing yet" outcome. `error` means the handler/connector threw and `runTool` caught it.
 * Emptiness is a first-class value, never an exception. Raw failure text is never carried here: it
 * could leak credentials to the engine (CWE-209). `failure` is a code-owned class derived from typed
 * error fields. `detail` says why a request was refused as written, so the engine can correct it,
 * and holds only text a connector vetted as describing the request. Both outcomes carry the durable
 * audit row id, returned only after persistence completes.
 */
export type ToolResult<O> =
  | { available: true; data: O; evidenceId: string }
  | {
      available: false;
      reason: 'error';
      failure?: ToolFailure;
      detail?: string;
      evidenceId: string;
    };

/** Result produced by a tool handler before the dispatcher persists its audit row. */
export type ToolHandlerResult<O> =
  | { available: true; data: O }
  | { available: false; reason: 'error'; failure?: ToolFailure; detail?: string };

/** Why a tool call failed, classified from typed error fields, never from provider text. */
export type ToolFailure =
  | 'timeout'
  | 'permission_denied'
  | 'not_found'
  | 'rate_limited'
  | 'unreachable'
  | 'target_not_allowed'
  | 'invalid_request'
  | 'provider_error';

export type ToolOutcome = 'data' | 'error';

/**
 * One record per tool run. `input` is the raw, validated tool input, stored unredacted.
 */
export interface ToolAuditRecord {
  tool: string;
  tenantId: string;
  incidentId: string;
  input: unknown;
  latencyMs: number;
  outcome: ToolOutcome;
  /**
   * The tool output, present only for a `data` run (working memory). `runTool` passes the SAME
   * value here and to the model; the sink stores it unredacted, replacing only characters jsonb rejects.
   * For an `error` run it is `{ failure }` when the failure was classified, plus `detail` when the
   * refusal named its reason, otherwise absent.
   */
  output?: unknown;
}

/**
 * Sink for one audit entry per tool run. Resolves to the durable row id only after persistence.
 */
export interface ToolAuditSink {
  record(entry: ToolAuditRecord): Promise<string>;
}

export interface ToolContext {
  tenantId: string;
  incidentId: string;
  /** The incident's primary service; tools may use it as the default subject of a query. */
  service: string;
  /**
   * Resolves the tenant's enabled connectors (the injection point for tests and the DB
   * provider). The worker resolves these once per run to build the per-tenant connector-tool
   * surface; a platform tool that reads its own store ignores them.
   */
  resolveConnectors(): Promise<IDataSourceConnector[]>;
  audit: ToolAuditSink;
  /**
   * The run's cancellation, for example its job deadline. Handlers pass it to provider requests,
   * and `runTool` rethrows its reason rather than recording an aborted call as a tool error.
   */
  signal?: AbortSignal;
}

export interface ToolDefinition<I, O> {
  name: string;
  description: string;
  inputSchema: ZodType<I>;
  handler(ctx: ToolContext, input: I): Promise<ToolHandlerResult<O>>;
}
