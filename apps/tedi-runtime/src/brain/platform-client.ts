import {
	CHAT_SESSION_HEADER,
	chatSessionKey,
} from "@tedix/api-contract/utils/runtime-identity";
import { formatTraceparent } from "@tedix/mcp-shared/trace-context";
/**
 * PlatformClient — Tedix oRPC API contract + HTTP implementation.
 *
 * `PlatformClient` is the runtime-neutral interface every bridge consumes
 * (memory_learn, recordRationale, recordSkill, etc.). Implementations:
 *
 * - `HttpPlatformClient` — direct HTTP calls to `/rpc/{router}/{procedure}`,
 *   authenticated via Descope access-key exchange or an injected API service
 *   binding fetcher.
 *
 * Transport is owned by `@tedix/api-client`; this wrapper only selects the
 * procedure path, caller identity, and authentication mode.
 */

import { randomUUID } from "node:crypto";
import { callRpc } from "@tedix/api-client/internal";
import type {
	WebSearchInput,
	WebSearchOutput,
} from "@tedix/api-contract/schemas/web-search";
import { DescopeAccessKeyExchange } from "@tedix/auth/access-key-exchange";
import {
	memoryMethods,
	type PlatformClientMemory,
	type RationaleChainResult,
} from "./platform-client-memory";
import {
	skillsMethods,
	type PlatformClientSkills,
} from "./platform-client-skills";
import { workMethods, type PlatformClientWork } from "./platform-client-work";
import {
	runtimeMethods,
	type PlatformClientRuntime,
} from "./platform-client-runtime";

// ── Public types (shared across implementations) ─────────────────────────────

export interface PlatformClientConfig {
	apiBaseUrl: string;
	descopeAccessKey?: string;
	descopeProjectId?: string;
	descopeBaseUrl?: string;
	apiAuthMode?: "descope" | "service-binding";
	tediId: string;
	organizationId?: string;
	/**
	 * Least-privilege machine scopes delegated by a trusted service-binding
	 * caller. The API authenticates the binding transport separately and only
	 * authorizes scoped procedures when this explicit grant is present.
	 */
	serviceBindingScopes?: readonly string[];
	/**
	 * Optional fetch implementation. When the runtime shares a Cloudflare service
	 * binding to the API Worker (`env.API_SERVICE`), pass its `fetch` here so RPC
	 * calls travel over the binding instead of the public edge. Service-binding
	 * transport is required for `apiAuthMode: "service-binding"` to actually be
	 * trusted by apps/api: its public ingress strips `X-Service-Binding`, so the
	 * marker survives only on the binding's InternalEntrypoint. A plain global
	 * `fetch` to a public API hostname is rejected as a non-service-binding
	 * caller. Defaults to global `fetch`.
	 */
	fetch?: typeof fetch;
}

/**
 * The runtime-neutral platform writer surface consumed by bridges.
 *
 * The Agent runtime uses `HttpPlatformClient` with Descope authentication or
 * an injected API service binding fetcher.
 */
export interface PlatformClient
	extends
		PlatformClientMemory,
		PlatformClientSkills,
		PlatformClientWork,
		PlatformClientRuntime {
	/** Bind/clear the active turn's episode id for cognitive-write correlation (P0.2). */
	setEpisodeTrace(traceId: string | null): void;
	muscleRegister(params: {
		name: string;
		description: string;
		kind?: string;
		origin?: string;
	}): Promise<{ entry?: { id?: string } }>;
	/** Public web search through the deployment's model gateway. */
	searchWeb(params: WebSearchInput): Promise<WebSearchOutput>;
}

export interface PlatformClientRequest {
	readonly tediId: string;
	readonly organizationId: string | undefined;
	readonly episodeTrace: string | null;
	rpc<T = unknown>(
		router: string,
		procedure: string,
		input: Record<string, unknown>,
		timeoutMs?: number,
		retryStatusCodes?: readonly number[],
		options?: {
			retry?: number;
			retryDelayMs?: number | ((attempt: number) => number);
			/** Aborts this call alongside the request-scoped signal. */
			signal?: AbortSignal;
			/** The chat this call answers in. */
			chatSession?: string;
		},
	): Promise<T>;
	getRationaleChain(limit: number): Promise<RationaleChainResult>;
}

// ── Internal helpers ─────────────────────────────────────────────────────────

const RPC_TIMEOUT_MS = 15_000;

// ── HttpPlatformClient ───────────────────────────────────────────────────────

export class HttpPlatformClient implements PlatformClient {
	private readonly apiBaseUrl: string;
	private readonly accessKeyExchange: DescopeAccessKeyExchange | null;
	private readonly apiAuthMode: "descope" | "service-binding";
	private readonly tediId: string;
	private readonly organizationId: string | undefined;
	private readonly serviceBindingScopes: readonly string[];
	private readonly fetchImpl: typeof fetch;
	/** Episode trace bound to the active turn (P0.2). Null = out-of-turn. */
	private episodeTrace: string | null = null;
	private chatSession: string | undefined;
	private requestSignal?: AbortSignal;
	private readonly config: PlatformClientConfig;

	private readonly request: PlatformClientRequest;
	/**
	 * Bind (or clear) the active turn's episode id so every brain RPC made during
	 * the turn is correlated under it. Safe as a single mutable field because the
	 * runtime serializes turns per DO instance (mirrors the DO's own turn-state
	 * invariant). Pass null at turn end so out-of-turn calls fall back to random.
	 */
	setEpisodeTrace(traceId: string | null): void {
		this.episodeTrace = traceId;
	}

	constructor(
		config: PlatformClientConfig,
		sharedAuth?: DescopeAccessKeyExchange | null,
	) {
		this.config = { ...config };
		this.apiBaseUrl = config.apiBaseUrl;
		this.apiAuthMode = config.apiAuthMode ?? "descope";
		this.accessKeyExchange =
			sharedAuth ??
			(config.descopeAccessKey && config.descopeProjectId
				? new DescopeAccessKeyExchange({
						descopeAccessKey: config.descopeAccessKey,
						descopeProjectId: config.descopeProjectId,
						descopeBaseUrl: config.descopeBaseUrl,
					})
				: null);
		this.tediId = config.tediId;
		this.organizationId = config.organizationId;
		this.serviceBindingScopes = config.serviceBindingScopes ?? [];
		this.fetchImpl = config.fetch ?? fetch;

		const client = this;
		this.request = {
			tediId: this.tediId,
			organizationId: this.organizationId,
			get episodeTrace() {
				return client.episodeTrace;
			},
			rpc: this.rpc.bind(this),
			getRationaleChain: (limit) => this.getRationaleChain(limit),
		};
	}

	/** Independent run cancellation/attribution; authentication cache stays shared. */
	forRequest(context: {
		signal: AbortSignal;
		traceId: string;
		/** The chat this run answers in; what it learns stays with that chat. */
		sessionKey?: string | null;
	}): HttpPlatformClient {
		const scoped = new HttpPlatformClient(this.config, this.accessKeyExchange);
		scoped.requestSignal = context.signal;
		scoped.episodeTrace = context.traceId;
		scoped.chatSession = chatSessionKey(context.sessionKey);
		return scoped;
	}

	// ── API methods ──────────────────────────────────────────────────────────

	async getTurnMemory(...args: Parameters<typeof memoryMethods.getTurnMemory>) {
		return memoryMethods.getTurnMemory.apply(this.request, args);
	}

	async memorySearch(...args: Parameters<typeof memoryMethods.memorySearch>) {
		return memoryMethods.memorySearch.apply(this.request, args);
	}

	/**
	 * Durable execution stamp for a cognitive cron fire. `phase: "started"`
	 * marks the fire running at dispatch; `phase: "finished"` seals it
	 * success/failure with a JSON transitions summary. Writes the
	 * `tedi_cron_executions` ledger `flywheel.get_flywheel_cron_status` reads.
	 */
	async recordCronExecution(
		...args: Parameters<typeof runtimeMethods.recordCronExecution>
	) {
		return runtimeMethods.recordCronExecution.apply(this.request, args);
	}

	/**
	 * Trajectory mining (WS2): deterministic consolidation operator — mines
	 * recurring successful tool-call sequences from this tedi's evidence-linked
	 * rationale episodes into draft Skill Workshop proposals. Invoked from the
	 * skill-development cognitive cron fire; also exposed as the
	 * `mine_skill_candidates` MCP tool for manual runs.
	 */
	async mineSkillCandidates(
		...args: Parameters<typeof skillsMethods.mineSkillCandidates>
	) {
		return skillsMethods.mineSkillCandidates.apply(this.request, args);
	}

	async recordRuntimeEvent(
		...args: Parameters<typeof runtimeMethods.recordRuntimeEvent>
	) {
		return runtimeMethods.recordRuntimeEvent.apply(this.request, args);
	}

	async recordArtifact(
		...args: Parameters<typeof runtimeMethods.recordArtifact>
	) {
		return runtimeMethods.recordArtifact.apply(this.request, args);
	}

	async getArtifact(...args: Parameters<typeof runtimeMethods.getArtifact>) {
		return runtimeMethods.getArtifact.apply(this.request, args);
	}

	async getMemoryOwnership() {
		return runtimeMethods.getMemoryOwnership.apply(this.request);
	}

	async listArtifacts(
		...args: Parameters<typeof runtimeMethods.listArtifacts>
	) {
		return runtimeMethods.listArtifacts.apply(this.request, args);
	}

	async listRuntimeEvents(
		...args: Parameters<typeof runtimeMethods.listRuntimeEvents>
	) {
		return runtimeMethods.listRuntimeEvents.apply(this.request, args);
	}

	async stopRuntimeRun(
		...args: Parameters<typeof runtimeMethods.stopRuntimeRun>
	) {
		return runtimeMethods.stopRuntimeRun.apply(this.request, args);
	}

	async ensureActiveHarnessVersion(
		...args: Parameters<typeof runtimeMethods.ensureActiveHarnessVersion>
	) {
		return runtimeMethods.ensureActiveHarnessVersion.apply(this.request, args);
	}

	async recordTraceBundle(
		...args: Parameters<typeof runtimeMethods.recordTraceBundle>
	) {
		return runtimeMethods.recordTraceBundle.apply(this.request, args);
	}

	async recordEvalResult(
		...args: Parameters<typeof runtimeMethods.recordEvalResult>
	) {
		return runtimeMethods.recordEvalResult.apply(this.request, args);
	}

	async recordEvalRun(
		...args: Parameters<typeof runtimeMethods.recordEvalRun>
	) {
		return runtimeMethods.recordEvalRun.apply(this.request, args);
	}

	async rankSkills(...args: Parameters<typeof skillsMethods.rankSkills>) {
		return skillsMethods.rankSkills.apply(this.request, args);
	}

	async rankDiscovery(...args: Parameters<typeof skillsMethods.rankDiscovery>) {
		return skillsMethods.rankDiscovery.apply(this.request, args);
	}

	async findSkills(...args: Parameters<typeof skillsMethods.findSkills>) {
		return skillsMethods.findSkills.apply(this.request, args);
	}

	async listSkillsForTedi(
		...args: Parameters<typeof skillsMethods.listSkillsForTedi>
	) {
		return skillsMethods.listSkillsForTedi.apply(this.request, args);
	}

	async getSkillForMcp(
		...args: Parameters<typeof skillsMethods.getSkillForMcp>
	) {
		return skillsMethods.getSkillForMcp.apply(this.request, args);
	}

	async memoryLearn(...args: Parameters<typeof memoryMethods.memoryLearn>) {
		return memoryMethods.memoryLearn.apply(this.request, args);
	}

	async getRationaleChain(
		...args: Parameters<typeof memoryMethods.getRationaleChain>
	) {
		return memoryMethods.getRationaleChain.apply(this.request, args);
	}

	async getContrastiveDecisions(
		...args: Parameters<typeof memoryMethods.getContrastiveDecisions>
	) {
		return memoryMethods.getContrastiveDecisions.apply(this.request, args);
	}

	async createWorkItem(...args: Parameters<typeof workMethods.createWorkItem>) {
		return workMethods.createWorkItem.apply(this.request, args);
	}

	async updateWorkItemSpecification(
		...args: Parameters<typeof workMethods.updateWorkItemSpecification>
	) {
		return workMethods.updateWorkItemSpecification.apply(this.request, args);
	}

	async acceptWorkItem(...args: Parameters<typeof workMethods.acceptWorkItem>) {
		return workMethods.acceptWorkItem.apply(this.request, args);
	}

	async listWorkAttemptSteps(
		...args: Parameters<typeof workMethods.listWorkAttemptSteps>
	) {
		return workMethods.listWorkAttemptSteps.apply(this.request, args);
	}

	async previewAgentRunScreenshot(
		...args: Parameters<typeof workMethods.previewAgentRunScreenshot>
	) {
		return workMethods.previewAgentRunScreenshot.apply(this.request, args);
	}

	async sendWorkAttemptMessage(
		...args: Parameters<typeof workMethods.sendWorkAttemptMessage>
	) {
		return workMethods.sendWorkAttemptMessage.apply(this.request, args);
	}

	async stopWorkAttempt(
		...args: Parameters<typeof workMethods.stopWorkAttempt>
	) {
		return workMethods.stopWorkAttempt.apply(this.request, args);
	}

	async tellPersonAboutAgentRun(
		...args: Parameters<typeof workMethods.tellPersonAboutAgentRun>
	) {
		return workMethods.tellPersonAboutAgentRun.apply(this.request, args);
	}

	async readTediCoreMemory(
		...args: Parameters<typeof memoryMethods.readTediCoreMemory>
	) {
		return memoryMethods.readTediCoreMemory.apply(this.request, args);
	}

	async editTediCoreMemory(
		...args: Parameters<typeof memoryMethods.editTediCoreMemory>
	) {
		return memoryMethods.editTediCoreMemory.apply(this.request, args);
	}

	async readTediMemoryNote(
		...args: Parameters<typeof memoryMethods.readTediMemoryNote>
	) {
		return memoryMethods.readTediMemoryNote.apply(this.request, args);
	}

	async writeTediMemoryNote(
		...args: Parameters<typeof memoryMethods.writeTediMemoryNote>
	) {
		return memoryMethods.writeTediMemoryNote.apply(this.request, args);
	}

	async listAgentRuns(...args: Parameters<typeof workMethods.listAgentRuns>) {
		return workMethods.listAgentRuns.apply(this.request, args);
	}

	async listMachines(...args: Parameters<typeof workMethods.listMachines>) {
		return workMethods.listMachines.apply(this.request, args);
	}

	async requestMachineToolCall(
		...args: Parameters<typeof workMethods.requestMachineToolCall>
	) {
		return workMethods.requestMachineToolCall.apply(this.request, args);
	}

	async readMachineToolCall(
		...args: Parameters<typeof workMethods.readMachineToolCall>
	) {
		return workMethods.readMachineToolCall.apply(this.request, args);
	}

	async listWorkApprovalInbox(
		...args: Parameters<typeof workMethods.listWorkApprovalInbox>
	) {
		return workMethods.listWorkApprovalInbox.apply(this.request, args);
	}

	async decideWorkApproval(
		...args: Parameters<typeof workMethods.decideWorkApproval>
	) {
		return workMethods.decideWorkApproval.apply(this.request, args);
	}

	async searchWeb(params: WebSearchInput): Promise<WebSearchOutput> {
		return this.rpc("webSearch", "search", params);
	}

	async startWorkAttempt(
		...args: Parameters<typeof workMethods.startWorkAttempt>
	) {
		return workMethods.startWorkAttempt.apply(this.request, args);
	}

	async listWorkAttempts(
		...args: Parameters<typeof workMethods.listWorkAttempts>
	) {
		return workMethods.listWorkAttempts.apply(this.request, args);
	}

	async heartbeatWorkAttempt(
		...args: Parameters<typeof workMethods.heartbeatWorkAttempt>
	) {
		return workMethods.heartbeatWorkAttempt.apply(this.request, args);
	}

	async settleWorkAttempt(
		...args: Parameters<typeof workMethods.settleWorkAttempt>
	) {
		return workMethods.settleWorkAttempt.apply(this.request, args);
	}

	async submitWorkEvidence(
		...args: Parameters<typeof workMethods.submitWorkEvidence>
	) {
		return workMethods.submitWorkEvidence.apply(this.request, args);
	}

	async completeWorkItem(
		...args: Parameters<typeof workMethods.completeWorkItem>
	) {
		return workMethods.completeWorkItem.apply(this.request, args);
	}

	async inspectStewardWork(
		...args: Parameters<typeof workMethods.inspectStewardWork>
	) {
		return workMethods.inspectStewardWork.apply(this.request, args);
	}

	async completeStewardWork(
		...args: Parameters<typeof workMethods.completeStewardWork>
	) {
		return workMethods.completeStewardWork.apply(this.request, args);
	}

	async closeoutDelegatedWorkItem(
		...args: Parameters<typeof workMethods.closeoutDelegatedWorkItem>
	) {
		return workMethods.closeoutDelegatedWorkItem.apply(this.request, args);
	}

	async muscleRegister(params: {
		name: string;
		description: string;
		kind?: string;
		origin?: string;
	}): Promise<{ entry?: { id?: string } }> {
		return this.rpc("muscle", "register", {
			tediId: this.tediId,
			kind: params.kind || "action_template",
			name: params.name,
			description: params.description,
			origin: params.origin || "crystallized",
		});
	}

	async getRationaleRecord(
		...args: Parameters<typeof memoryMethods.getRationaleRecord>
	) {
		return memoryMethods.getRationaleRecord.apply(this.request, args);
	}

	async createRationaleRecord(
		...args: Parameters<typeof memoryMethods.createRationaleRecord>
	) {
		return memoryMethods.createRationaleRecord.apply(this.request, args);
	}

	async completeRationaleRecord(
		...args: Parameters<typeof memoryMethods.completeRationaleRecord>
	) {
		return memoryMethods.completeRationaleRecord.apply(this.request, args);
	}

	async recordSkill(...args: Parameters<typeof skillsMethods.recordSkill>) {
		return skillsMethods.recordSkill.apply(this.request, args);
	}

	async improveSkill(...args: Parameters<typeof skillsMethods.improveSkill>) {
		return skillsMethods.improveSkill.apply(this.request, args);
	}

	async getDomains(...args: Parameters<typeof memoryMethods.getDomains>) {
		return memoryMethods.getDomains.apply(this.request, args);
	}

	// ── Transport ────────────────────────────────────────────────────────────

	private async rpc<T = unknown>(
		router: string,
		procedure: string,
		input: Record<string, unknown>,
		timeoutMs = RPC_TIMEOUT_MS,
		retryStatusCodes?: readonly number[],
		options?: {
			retry?: number;
			retryDelayMs?: number | ((attempt: number) => number);
			/** Aborts this call alongside the request-scoped signal. */
			signal?: AbortSignal;
			chatSession?: string;
		},
	): Promise<T> {
		const signal =
			options?.signal && this.requestSignal
				? AbortSignal.any([options.signal, this.requestSignal])
				: (options?.signal ?? this.requestSignal);
		signal?.throwIfAborted();
		const headers = await this.getHeaders();
		const chatSession = options?.chatSession ?? this.chatSession;
		if (chatSession) headers[CHAT_SESSION_HEADER] = chatSession;
		signal?.throwIfAborted();
		const procedurePath = procedure.replace(/\./g, "/");
		// Keep cognitive writes on the active turn's trace.
		headers.traceparent =
			(this.episodeTrace && formatTraceparent(this.episodeTrace)) ||
			formatTraceparent(randomUUID())!;

		return callRpc<T>([router, ...procedurePath.split("/")], input, {
			apiUrl: this.apiBaseUrl,
			fetch: this.fetchImpl,
			headers,
			timeoutMs,
			signal,
			...(retryStatusCodes
				? {
						retry: options?.retry ?? 1,
						...(options?.retryDelayMs === undefined
							? {}
							: { retryDelayMs: options.retryDelayMs }),
						retryStatusCodes,
					}
				: {}),
		});
	}

	private async getHeaders(): Promise<Record<string, string>> {
		const headers: Record<string, string> = {
			Accept: "application/json",
			"Accept-Encoding": "identity",
			"Content-Type": "application/json",
			"X-Tedix-Tedi-Id": this.tediId,
			"X-Tedix-Caller": "brain-bridge",
			"X-Tedix-Caller-Source": "http-platform-client",
		};
		if (this.organizationId) {
			headers["X-Tedix-Org-Id"] = this.organizationId;
		}
		if (this.apiAuthMode === "service-binding") {
			headers["X-Service-Binding"] = "true";
			if (this.serviceBindingScopes.length > 0) {
				headers["X-Tedix-Tedi-Scopes"] = this.serviceBindingScopes.join(" ");
			}
			return headers;
		}

		const jwt = await this.getToken();
		headers.Authorization = `Bearer ${jwt}`;
		return headers;
	}

	// ── Descope JWT Exchange ─────────────────────────────────────────────────

	private async getToken(): Promise<string> {
		if (!this.accessKeyExchange) {
			throw new Error("Descope exchange requires project id and access key");
		}
		return this.accessKeyExchange.getToken();
	}
}
