import { structuredResultIdentity } from "@tedix/mcp-shared/result-identity";
import {
	McpClientManager,
	type McpCompletionRef,
	type McpDiscoveryCacheEvent,
} from "./client-manager.js";
import {
	createAgentElicitationResolver,
	type ElicitationModel,
} from "./elicitation-resolver.js";
import {
	callUnifiedTool,
	collectionReadsFromError,
	executeCode,
	listNamespaces,
	readObservationsFromError,
	searchTools,
	type RuntimeCodeModeHost,
	type ToolExecutionOutcome,
} from "./runtime-code-mode.js";
import {
	discoverCredentialBoundCallables,
	discoverCredentialBoundReviewCallables,
	ensureCredentialBoundReviewServer,
	type RuntimeCredentialBoundHost,
} from "./runtime-credential-bound.js";
import {
	getSkillTool,
	listGuidanceResources,
	readDirectory,
	readDirectoryTool,
	readGuidance,
	readResource,
	readResourceTool,
	type RuntimeGuidanceReadHost,
	type RuntimeResourceToolHost,
} from "./runtime-guidance.js";
import {
	buildGuidanceContext,
	getSystemInstructions,
	getToolSpecs,
} from "./runtime-instructions.js";
import {
	DEFAULT_MAX_TOOL_RESULT_CHARS,
	retentionFailureMessage,
	serializedResultChars,
	truncatePayload,
	withRetentionMetadata,
	type ProjectedToolResult,
} from "./runtime-result-retention.js";
import {
	createRuntimeSyncHost,
	ensureSynced,
	withTimeout,
	type RuntimeSyncHost,
} from "./runtime-sync.js";
import type {
	McpElicitationResolver,
	McpGuidanceInfo,
	PrivateCallMeta,
} from "./types.js";

export type {
	McpCompletionRef,
	McpCompletionResult,
} from "./client-manager.js";

export interface AssignedMcpServer {
	serverId: string;
	url: string;
	transport: "streamable-http";
}

export interface ResolvedMcpCredentials {
	headers: Record<string, string>;
	expiresAt?: number | null;
	connectionRequired?: {
		providerId: string;
		connectUrl: string;
		providerName: string;
	};
	/**
	 * Present when the platform refused the connection because the target
	 * external MCP endpoint has no catalog row (the catalog is the connection
	 * allowlist; fail-closed). Terminal — do not retry the connection.
	 */
	catalogRefused?: {
		endpoint: string;
		reason: string;
	};
}

export interface TedixMcpRuntimeBinding {
	conversationId: string;
	runId: string;
	traceId?: string | null;
	tracestate?: string | null;
	workItemId?: string | null;
	/** Trusted host constraints applied by the AI adapter before dispatch. */
	toolArgumentConstraints?: Record<string, string> | null;
	toolNamespacePrefix?: string | null;
	/** Exact non-host callables admitted by the signed embedded session. */
	toolAllowedCallables?: readonly string[] | null;
	/** Restrict this turn's Code Mode transport to the canonical Work gateway. */
	credentialBoundReviewOnly?: boolean;
	/** Private per-invocation proof; never serialized into tool arguments or event payloads. */
	embeddedSessionToken?: string;
}

export interface TedixMcpRuntimePlatform {
	listServers(): Promise<AssignedMcpServer[]>;
	resolveCredentials(serverUrl: string): Promise<ResolvedMcpCredentials>;
	recordToolEvent?(event: {
		kind: "tool.started" | "tool.completed" | "tool.failed";
		sequence: number;
		idSuffix: string;
		conversationId: string;
		runId: string;
		payload: Record<string, unknown>;
	}): Promise<void>;
}

export interface TedixMcpToolSpec {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export interface TedixMcpToolCallRecord {
	name: string;
	args: Record<string, unknown>;
	ok: boolean;
	serverId?: string;
	error?: string;
}

export type TedixMcpToolTimeoutPolicy =
	| number
	| Partial<Record<string, number>>
	| ((name: string) => number);

export interface RetainedToolResultRef {
	resultId: string;
	totalChars: number;
}

export interface RetainToolResultInput {
	binding: TedixMcpRuntimeBinding;
	toolName: string;
	result: unknown;
	resultIdentity?: string;
}

export interface TedixMcpRuntimeOptions {
	platform: TedixMcpRuntimePlatform;
	manager?: McpClientManager;
	/**
	 * Open assigned servers from the modern sessionless snapshot directly.
	 * Worker/DO runtimes should enable this when their assigned Tedix gateways
	 * are modern-only: attempting an SDK session first allocates a client and
	 * transport that cannot connect, then duplicates that state during the
	 * stateless fallback. The default remains SDK-first for external consumers.
	 */
	preferStatelessConnections?: boolean;
	maxConnections?: number;
	syncTtlMs?: number;
	connectRetryDelayMs?: number;
	coldSyncRetryDelayMs?: number;
	credentialCacheTtlMs?: number;
	credentialRefreshSkewMs?: number;
	maxToolResultChars?: number;
	ledgerPayloadMaxChars?: number;
	/** Retain an oversized successful result behind a caller-scoped opaque handle. */
	retainToolResult?: (
		input: RetainToolResultInput,
	) => Promise<RetainedToolResultRef>;
	toolTimeoutMs?: TedixMcpToolTimeoutPolicy;
	/**
	 * Per-server connection timeout applied inside `connectServer`. Guards against
	 * an unbounded upstream connect/listTools fetch that would otherwise hang
	 * `ensureSynced` forever. Defaults to 25 s — well above a healthy sync,
	 * far below the ~15-min orphan sweep. A timeout rejection flows into
	 * `ensureSynced`'s last-known-good fallback or throws if no connections exist.
	 */
	connectTimeoutMs?: number;
	/**
	 * Per-call timeout for the OPTIONAL stateless-snapshot lists
	 * (`resources/list`, `resources/templates/list`, `prompts/list`). A slow
	 * optional list past this bound degrades to `[]` instead of gating connect
	 * behind its latency. Set this below `connectTimeoutMs` on runtimes with a
	 * tight connect budget so an aggregate gateway's slow `resources/list` cannot
	 * time out the whole connect (and poison the sync-failure backoff) after the
	 * required `tools/list` was already ready. Undefined = unbounded.
	 */
	optionalSnapshotListTimeoutMs?: number;
	deferOptionalDiscovery?: boolean;
	logger?: Pick<Console, "warn">;
	/** Fail-soft sink for bounded, credential-free discovery cache metrics. */
	onDiscoveryCacheEvent?: (event: McpDiscoveryCacheEvent) => void;
	/** Dormant private factory: a caller must capture genuine model authority independently of these correlation labels. */
	elicitationModelForInvocation?: (context: {
		binding: Readonly<TedixMcpRuntimeBinding>;
		signal: AbortSignal;
	}) => ElicitationModel | undefined;
}

const DEFAULT_LEDGER_PAYLOAD_MAX_CHARS = 4_000;
const DEFAULT_TOOL_TIMEOUT_MS = 15_000;
const CODE_TOOL_TIMEOUT_MS = 25_000;
const TOOL_SEQ_BASE = 100;

/**
 * Cap on distinct runs whose tool-sequence counters are tracked concurrently on
 * a single shared runtime instance. Real tedi DOs run 2-3 overlapping turns; 32
 * is far above that and bounds memory on a long-lived instance via FIFO
 * eviction (Map preserves insertion order).
 */
const MAX_TRACKED_TOOL_RUNS = 32;

function timeoutFor(
	policy: TedixMcpToolTimeoutPolicy | undefined,
	name: string,
): number {
	if (typeof policy === "function") return policy(name);
	if (typeof policy === "number") return policy;
	const configured = policy?.[name];
	if (typeof configured === "number") return configured;
	if (name === "tedix_mcp_code") return CODE_TOOL_TIMEOUT_MS;
	return DEFAULT_TOOL_TIMEOUT_MS;
}

export class TedixMcpRuntime {
	private readonly manager: McpClientManager;
	private readonly syncHost: RuntimeSyncHost;
	private readonly toolHost: RuntimeCodeModeHost & RuntimeResourceToolHost;
	private readonly maxToolResultChars: number;
	private readonly ledgerPayloadMaxChars: number;
	private readonly retainToolResult?: TedixMcpRuntimeOptions["retainToolResult"];
	private readonly toolTimeoutMs?: TedixMcpToolTimeoutPolicy;
	private readonly logger: Pick<Console, "warn">;
	private readonly toolCallLog: TedixMcpToolCallRecord[] = [];
	private binding: TedixMcpRuntimeBinding | null = null;
	private toolSeq = 0;
	/**
	 * Per-run tool-sequence counters. This runtime instance is SHARED across
	 * concurrent turns on one tedi DO, so a single `toolSeq` field would be reset
	 * to 0 by a sibling turn's `bindTurn` mid-flight — the later tool then reuses
	 * `callIdx=0`, collides on the `${runId}:tool.0.*` event id, and the ledger's
	 * idempotent insert silently drops it (the direct-path telemetry gap). Keying
	 * the counter by the CALLING turn's runId keeps each turn's tool sequence
	 * monotonic and collision-free regardless of concurrent bind/clear.
	 */
	private readonly toolSeqByRun = new Map<string, number>();

	constructor(private readonly options: TedixMcpRuntimeOptions) {
		this.manager =
			options.manager ??
			new McpClientManager(options.maxConnections ?? 25, {
				onDiscoveryCacheEvent: options.onDiscoveryCacheEvent,
				optionalSnapshotListTimeoutMs: options.optionalSnapshotListTimeoutMs,
				deferOptionalDiscovery: options.deferOptionalDiscovery,
				traceContext: () => {
					const binding = this.binding;
					if (!binding) return null;
					return {
						traceId: binding.traceId ?? binding.runId,
						tracestate: binding.tracestate,
						metadata: {
							"io.tedix/conversationId": binding.conversationId,
							"io.tedix/kernelRunId": binding.runId,
							...(binding.workItemId
								? { "io.tedix/workItemId": binding.workItemId }
								: {}),
						},
					};
				},
			});
		this.maxToolResultChars =
			options.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS;
		this.ledgerPayloadMaxChars =
			options.ledgerPayloadMaxChars ?? DEFAULT_LEDGER_PAYLOAD_MAX_CHARS;
		this.retainToolResult = options.retainToolResult;
		this.toolTimeoutMs = options.toolTimeoutMs;
		this.logger = options.logger ?? console;
		this.syncHost = createRuntimeSyncHost(this.manager, options, this.logger);
		this.toolHost = { manager: this.manager, toolCallLog: this.toolCallLog };
	}

	getManager(): McpClientManager {
		return this.manager;
	}

	getToolCallLog(): TedixMcpToolCallRecord[] {
		return this.toolCallLog.slice(-20);
	}

	bindTurn(binding: TedixMcpRuntimeBinding): void {
		this.binding = { ...binding, embeddedSessionToken: undefined };
		this.toolSeq = 0;
	}

	clearTurn(): void {
		// Best-effort: drop the finishing turn's per-run counter. Threaded per-call
		// bindings mean `this.binding` may already point at a sibling turn, so the
		// FIFO cap in `nextToolSeq` is the real memory backstop — this just keeps
		// the common single-turn case tidy.
		if (this.binding) this.toolSeqByRun.delete(this.binding.runId);
		this.binding = null;
		this.toolSeq = 0;
	}

	/**
	 * Next 0-based tool index for the CALLING turn. Keyed by `binding.runId` so
	 * concurrent turns on this shared instance never reset each other's counter
	 * (which produced duplicate `${runId}:tool.N.*` event ids that the ledger
	 * deduped away). Falls back to the legacy shared counter for callers that run
	 * without a binding.
	 */
	private nextToolSeq(binding: TedixMcpRuntimeBinding | null): number {
		if (!binding) {
			const idx = this.toolSeq;
			this.toolSeq += 1;
			return idx;
		}
		const cur = this.toolSeqByRun.get(binding.runId) ?? 0;
		if (cur === 0 && this.toolSeqByRun.size >= MAX_TRACKED_TOOL_RUNS) {
			// FIFO-evict the oldest tracked run to bound memory on a long-lived DO.
			const oldest = this.toolSeqByRun.keys().next().value;
			if (oldest !== undefined) this.toolSeqByRun.delete(oldest);
		}
		this.toolSeqByRun.set(binding.runId, cur + 1);
		return cur;
	}

	private async projectSuccessfulResult(
		result: unknown,
		binding: TedixMcpRuntimeBinding | null,
		toolName: string,
		resultIdentity?: string,
	): Promise<ProjectedToolResult> {
		const totalChars = serializedResultChars(result);
		const projection = truncatePayload(result, this.maxToolResultChars);
		if (totalChars <= this.maxToolResultChars)
			return { modelResult: projection };
		const safety = {
			providerCallReturned: true,
			doNotRetryProvider: true,
		};
		if (!binding || !this.retainToolResult) {
			return {
				modelResult: withRetentionMetadata(
					projection,
					{
						...safety,
						retained: false,
						totalChars,
						retentionError:
							"Full result retention is unavailable for this call.",
						instruction:
							"The original call returned. Retention status does not change its operation outcome. Do not repeat the provider action; inspect the preview and completionEvidence.",
					},
					this.maxToolResultChars,
				),
			};
		}
		try {
			const retainedResult = await this.retainToolResult({
				binding,
				toolName,
				result,
				resultIdentity,
			});
			return {
				retainedResult,
				modelResult: withRetentionMetadata(
					projection,
					{
						...safety,
						retained: true,
						resultId: retainedResult.resultId,
						totalChars: retainedResult.totalChars,
						instruction:
							"The original call returned. Retention status does not change its operation outcome. Use mcp_read_result to inspect it; do not repeat the provider action.",
					},
					this.maxToolResultChars,
				),
			};
		} catch (error) {
			const retentionError = retentionFailureMessage(error);
			return {
				retentionError,
				modelResult: withRetentionMetadata(
					projection,
					{
						...safety,
						retained: false,
						totalChars,
						retentionError,
						instruction:
							"The original call returned, but full result retention failed. Retention status does not change its operation outcome. Do not repeat the provider action; inspect the preview and completionEvidence.",
					},
					this.maxToolResultChars,
				),
			};
		}
	}

	getToolSpecs(): TedixMcpToolSpec[] {
		return getToolSpecs();
	}

	getSystemInstructions(): string {
		return getSystemInstructions();
	}

	/**
	 * Per-turn MCP guidance context for the Agent runtime's progressive disclosure.
	 * Lists each connected server's skill/guide/policy summaries plus skill://
	 * resource templates; callers inject the returned block into the system
	 * prompt every turn. Returns undefined when no servers are connected.
	 */
	buildGuidanceContext(): string | undefined {
		return buildGuidanceContext(this.manager);
	}

	/**
	 * Connected guidance resources (skill/guide/policy summaries) across all
	 * servers, used for guidance summaries and runtime traces.
	 */
	listGuidanceResources(): McpGuidanceInfo[] {
		return listGuidanceResources(this.manager);
	}

	private get guidanceHost(): RuntimeGuidanceReadHost {
		return { manager: this.manager, ensureSynced: () => this.ensureSynced() };
	}

	/**
	 * Read the full text of one guidance resource (e.g. a skill:// SKILL.md),
	 * returning the latest parsed metadata alongside the body.
	 */
	async readGuidance(
		serverId: string,
		uri: string,
	): Promise<{ text: string; guidance: McpGuidanceInfo }> {
		return readGuidance(this.guidanceHost, serverId, uri);
	}

	/**
	 * Read any MCP resource by server + URI. Backs the isolate `mcp_read_resource`
	 * tool so the model can follow skill:// cross-references and templates.
	 */
	async readResource(serverId: string, uri: string): Promise<unknown> {
		return readResource(this.guidanceHost, serverId, uri);
	}

	/**
	 * Read direct children of an MCP directory resource. This exposes the Skills
	 * extension's optional `resources/directory/read` method to tedis.
	 */
	async readDirectory(
		serverId: string,
		uri: string,
		cursor?: string,
	): Promise<unknown> {
		return readDirectory(this.guidanceHost, serverId, uri, cursor);
	}

	async ensureSynced(options: { force?: boolean } = {}): Promise<void> {
		return ensureSynced(this.syncHost, options);
	}

	private get credentialBoundHost(): RuntimeCredentialBoundHost {
		return {
			sync: this.syncHost,
			code: this.toolHost,
			ensureSynced: (options) => this.ensureSynced(options),
		};
	}

	async discoverCredentialBoundCallables(query: string): Promise<string[]> {
		return discoverCredentialBoundCallables(this.credentialBoundHost, query);
	}

	/**
	 * Establish and inspect only the canonical Work gateway used by independent
	 * evidence review. A review preflight must not be coupled to every unrelated
	 * app assigned to the reviewer, nor perform several forced full syncs.
	 */
	async discoverCredentialBoundReviewCallables(): Promise<string[]> {
		return discoverCredentialBoundReviewCallables(this.credentialBoundHost);
	}

	private async ensureCredentialBoundReviewServer(): Promise<string> {
		return ensureCredentialBoundReviewServer(this.credentialBoundHost);
	}

	async executeTool(
		name: string,
		args: Record<string, unknown>,
		opts?: {
			binding?: TedixMcpRuntimeBinding | null;
			signal?: AbortSignal;
			/** Internal preflight consumers validate structured results before inference. */
			resultAudience?: "machine";
			/** Host proof for this one `tedix_mcp_call_tool`; never logged or shown to the model. */
			privateMeta?: PrivateCallMeta;
		},
	): Promise<unknown> {
		// Per-turn binding threaded by the caller wins over the shared `this.binding`
		// field. This instance is SHARED across concurrent turns on one tedi DO, so
		// relying on `this.binding` let a sibling turn's bindTurn/clearTurn either
		// reset the sequence (→ duplicate event id → ledger dedups the event away)
		// or null the binding (→ dropped/misattributed event) — the direct-path
		// `tedix_mcp_code` telemetry gap. Threading the caller's binding + keying
		// the sequence by runId makes tool telemetry immune to that race.
		const originalBinding =
			opts && Object.hasOwn(opts, "binding")
				? (opts.binding ?? null)
				: this.binding;
		const binding = originalBinding
			? Object.freeze({ ...originalBinding })
			: null;
		const privateMeta = binding?.embeddedSessionToken
			? { "tedix/embedded-session": binding.embeddedSessionToken }
			: opts?.privateMeta;
		const callIdx = this.nextToolSeq(binding);
		const startSeq = TOOL_SEQ_BASE + callIdx * 2;
		const endSeq = startSeq + 1;
		const startedAt = Date.now();

		const toolTimeout = timeoutFor(this.toolTimeoutMs, name);
		const deadline = new AbortController();
		const signal = opts?.signal
			? AbortSignal.any([opts.signal, deadline.signal])
			: deadline.signal;
		// Capture this call's model and correlation once; subsequent bindTurn calls cannot change it.
		const model = binding
			? this.options.elicitationModelForInvocation?.({
					binding: Object.freeze({ ...binding }),
					signal,
				})
			: undefined;
		const resolver = createAgentElicitationResolver({
			model: model
				? async (request) => {
						signal.throwIfAborted();
						const result = await model(request);
						signal.throwIfAborted();
						return result;
					}
				: undefined,
			logger: this.logger,
		});

		await this.emitToolEvent({
			binding,
			kind: "tool.started",
			idSuffix: `tool.${callIdx}.started`,
			seq: startSeq,
			payload: { name, arguments: args },
		});
		// The envelope's `latencyMs` covers start-event persistence, connection
		// preparation AND the tool's own execution, which made a slow gateway
		// warm-up indistinguishable from a slow upstream API. Split the phases so
		// a latency claim names the phase it actually measured.
		const startEventMs = Date.now() - startedAt;
		let prepareMs = 0;
		let executeMs = 0;
		/** Null until the tool's own call starts, so a failure during connection
		 * preparation reports executeMs 0 rather than borrowing prepare time. */
		let executedAt: number | null = null;

		try {
			// Connection/discovery is part of this tool attempt. Keep it inside the
			// event envelope so a cold gateway timeout cannot disappear between a
			// model step's tool-call count and the durable tool ledger.
			const preparedAt = Date.now();
			const reviewServerId = binding?.credentialBoundReviewOnly
				? await this.ensureCredentialBoundReviewServer()
				: null;
			if (!reviewServerId) await this.ensureSynced();
			prepareMs = Date.now() - preparedAt;
			// Preserve the execution timeout budget while capturing its signal before preparation.
			const executionDeadline = AbortSignal.timeout(toolTimeout);
			executionDeadline.addEventListener(
				"abort",
				() => deadline.abort(executionDeadline.reason),
				{ once: true },
			);
			signal.throwIfAborted();
			executedAt = Date.now();
			const outcome = await withTimeout(
				this.executeToolInner(
					name,
					args,
					signal,
					reviewServerId,
					privateMeta,
					resolver,
				),
				toolTimeout,
				`tool '${name}'`,
			);
			executeMs = Date.now() - executedAt;
			const latencyMs = Date.now() - startedAt;
			const result = outcome.result;
			const resultIdentity =
				outcome.resultIdentity ?? structuredResultIdentity(result);
			const projected = await this.projectSuccessfulResult(
				result,
				binding,
				name,
				resultIdentity ? JSON.stringify(resultIdentity) : undefined,
			);
			await this.emitToolEvent({
				binding,
				kind: "tool.completed",
				idSuffix: `tool.${callIdx}.completed`,
				seq: endSeq,
				payload: {
					name,
					result: truncatePayload(
						projected.modelResult,
						this.ledgerPayloadMaxChars,
					),
					...(projected.retainedResult
						? { retainedResult: projected.retainedResult }
						: {}),
					...(projected.retentionError
						? { retentionError: projected.retentionError }
						: {}),
					...(resultIdentity ? { resultIdentity } : {}),
					...(outcome.resultProjection
						? { resultProjection: outcome.resultProjection }
						: {}),
					// Beside the result, never inside it: the result is the model's
					// projection and a receipt folded into it would be forgeable by
					// the same program whose execution it is supposed to attest.
					...(outcome.completionEvidence
						? { completionEvidence: outcome.completionEvidence }
						: {}),
					...(outcome.actionReceipts?.length
						? { actionReceipts: outcome.actionReceipts }
						: {}),
					...(outcome.readObservations?.length
						? { readObservations: outcome.readObservations }
						: {}),
					...(outcome.collectionReads?.length
						? { collectionReads: outcome.collectionReads }
						: {}),
					latencyMs,
					// Phase split of the window `latencyMs` measures. Content-free.
					timing: { startEventMs, prepareMs, executeMs },
				},
			});
			const returnedResult =
				opts?.resultAudience === "machine" ? result : projected.modelResult;
			return outcome.actionReceipts?.length
				? {
						result: returnedResult,
						actionReceipts: outcome.actionReceipts,
					}
				: returnedResult;
		} catch (err) {
			const latencyMs = Date.now() - startedAt;
			if (executedAt !== null) executeMs = Date.now() - executedAt;
			const error = err instanceof Error ? err.message : String(err);
			const readObservations = readObservationsFromError(err);
			const collectionReads = collectionReadsFromError(err);
			this.toolCallLog.push({ name, args, ok: false, error });
			await this.emitToolEvent({
				binding,
				kind: "tool.failed",
				idSuffix: `tool.${callIdx}.failed`,
				seq: endSeq,
				payload: {
					name,
					error,
					...(readObservations.length > 0 ? { readObservations } : {}),
					...(collectionReads.length > 0 ? { collectionReads } : {}),
					latencyMs,
					timing: { startEventMs, prepareMs, executeMs },
				},
			});
			throw err;
		}
	}

	private async emitToolEvent(opts: {
		binding: TedixMcpRuntimeBinding | null;
		kind: "tool.started" | "tool.completed" | "tool.failed";
		idSuffix: string;
		seq: number;
		payload: Record<string, unknown>;
	}): Promise<void> {
		const binding = opts.binding;
		if (!binding || !this.options.platform.recordToolEvent) return;
		try {
			await this.options.platform.recordToolEvent({
				kind: opts.kind,
				sequence: opts.seq,
				idSuffix: opts.idSuffix,
				conversationId: binding.conversationId,
				runId: binding.runId,
				payload: opts.payload,
			});
		} catch (err) {
			this.logger.warn(
				`[mcp-client-core] recordEvent ${opts.kind} failed (run=${binding.runId} seq=${opts.seq}):`,
				err instanceof Error ? err.message : err,
			);
		}
	}

	private async executeToolInner(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		preferredCodeServerId?: string | null,
		privateMeta?: PrivateCallMeta,
		resolver?: McpElicitationResolver,
	): Promise<ToolExecutionOutcome> {
		switch (name) {
			case "tedix_mcp_code":
				return await this.executeCode(
					args,
					signal,
					preferredCodeServerId,
					resolver,
				);
			case "tedix_mcp_list_namespaces":
				return await this.listNamespaces(args, signal, resolver);
			case "tedix_mcp_search_tools":
				return await this.searchTools(args, signal, resolver);
			case "tedix_mcp_call_tool":
				return await this.callUnifiedTool(args, signal, privateMeta, resolver);
			case "mcp_read_resource":
				return { result: await this.readResourceTool(args) };
			case "mcp_get_skill":
				return { result: await this.getSkillTool(args) };
			case "mcp_directory_read":
				return { result: await this.readDirectoryTool(args) };
			case "mcp_complete_argument":
				return { result: await this.completeArgumentTool(args) };
			default:
				throw new Error(`Unknown Tedix MCP function: ${name}`);
		}
	}

	private async readResourceTool(
		args: Record<string, unknown>,
	): Promise<unknown> {
		return readResourceTool(this.toolHost, args);
	}

	private async getSkillTool(args: Record<string, unknown>): Promise<unknown> {
		return getSkillTool(this.toolHost, args);
	}

	private async readDirectoryTool(
		args: Record<string, unknown>,
	): Promise<unknown> {
		return readDirectoryTool(this.toolHost, args);
	}

	/**
	 * 2026-07-28 `completion/complete` exposed to the MODEL as a deliberate
	 * resolution step (backs the `mcp_complete_argument` tool). The model calls
	 * this to list candidate values for a reference argument (`session_key`,
	 * `conversationId`, artifact `path`, …) before invoking the tool that needs
	 * it — the runtime never rewrites call arguments behind the model's back.
	 *
	 * Servers that don't advertise `completions` short-circuit to a structured
	 * `{ supported: false, values: [] }` no-op without a round-trip; zero
	 * candidates is likewise a non-error empty result.
	 */
	private async completeArgumentTool(
		args: Record<string, unknown>,
	): Promise<unknown> {
		const server = String(args.server ?? "").trim();
		const argumentName = String(args.argument ?? "").trim();
		if (!server) throw new Error("server is required");
		if (!argumentName) throw new Error("argument is required");
		if (!this.manager.serverSupportsCompletions(server)) {
			return {
				supported: false,
				values: [],
				note: `server "${server}" does not advertise the completions capability`,
			};
		}
		const partial = typeof args.partial === "string" ? args.partial : "";
		const resourceUri =
			typeof args.resourceUri === "string" && args.resourceUri.trim()
				? args.resourceUri.trim()
				: undefined;
		const promptName =
			typeof args.prompt === "string" && args.prompt.trim()
				? args.prompt.trim()
				: undefined;
		const ref: McpCompletionRef = resourceUri
			? { type: "ref/resource", uri: resourceUri }
			: { type: "ref/prompt", name: promptName ?? "tool_arguments" };
		const contextArgs =
			args.context &&
			typeof args.context === "object" &&
			!Array.isArray(args.context)
				? Object.fromEntries(
						Object.entries(args.context as Record<string, unknown>).filter(
							(entry): entry is [string, string] =>
								typeof entry[1] === "string",
						),
					)
				: undefined;
		const result = await this.manager.complete(
			server,
			ref,
			{ name: argumentName, value: partial },
			contextArgs && Object.keys(contextArgs).length > 0
				? { arguments: contextArgs }
				: undefined,
		);
		this.toolCallLog.push({
			name: "mcp_complete_argument",
			args: {
				server,
				argument: argumentName,
				...(partial ? { partial } : {}),
			},
			ok: true,
			serverId: server,
		});
		return {
			supported: true,
			values: result.values,
			...(result.total === undefined ? {} : { total: result.total }),
			...(result.hasMore === undefined ? {} : { hasMore: result.hasMore }),
		};
	}

	private async executeCode(
		args: Record<string, unknown>,
		signal?: AbortSignal,
		preferredCodeServerId?: string | null,
		resolver?: McpElicitationResolver,
	): Promise<ToolExecutionOutcome> {
		return executeCode(
			this.toolHost,
			args,
			signal,
			preferredCodeServerId,
			resolver,
		);
	}

	private async listNamespaces(
		args: Record<string, unknown>,
		signal?: AbortSignal,
		resolver?: McpElicitationResolver,
	): Promise<ToolExecutionOutcome> {
		return listNamespaces(this.toolHost, args, signal, resolver);
	}

	private async searchTools(
		args: Record<string, unknown>,
		signal?: AbortSignal,
		resolver?: McpElicitationResolver,
	): Promise<ToolExecutionOutcome> {
		return searchTools(this.toolHost, args, signal, resolver);
	}

	private async callUnifiedTool(
		args: Record<string, unknown>,
		signal?: AbortSignal,
		privateMeta?: PrivateCallMeta,
		resolver?: McpElicitationResolver,
	): Promise<ToolExecutionOutcome> {
		return callUnifiedTool(this.toolHost, args, signal, privateMeta, resolver);
	}
}
