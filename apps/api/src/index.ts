/**
 * Tedix API Worker — thin entrypoint (startup-CPU guard)
 *
 * Cloudflare deploy validation enforces a 1-second script-startup CPU limit
 * (error 10021). Evaluating the full router/contract/schema graph at module
 * scope exceeds it, so this entrypoint keeps startup minimal:
 *
 * - The Hono app + oRPC handlers + cron/queue handlers live in ./worker-app and are
 *   loaded via dynamic import on the first event.
 * - Durable Objects must be exported as real classes, so they (and their
 *   shared import graph) stay eager — measured well under the limit.
 * - Workflow classes are lazy shims: the runtime only needs the exported
 *   class at startup; each shim dynamically imports its implementation when
 *   `run()` fires.
 *
 * Do not add static imports of the router graph (./rpc/**, ./workflows/**)
 * here — that silently re-eagers the whole bundle and re-breaks deploys.
 */
import { bindMcpServicePrincipal } from "./service-principal";
import type { WorkstationLeasePayloadStore } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import {
	latestRequiredCoreMigration,
	postgresSchemaIssue,
} from "./core-schema";
import { releaseManifest } from "@tedix/api-contract/utils/release-manifest";
import { stripServiceBindingMarker } from "@tedix/worker-kit/request-auth";
import { isolateColo } from "@tedix/worker-kit/colo";
import {
	jobKind,
	runQueuePlaced,
	runScheduledPlaced,
	serveRelay,
} from "./placed-relay";
import {
	DurableObject,
	env as workerEnv,
	waitUntil,
	WorkerEntrypoint,
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import {
	installCoreChangeSink,
	type CoreChange,
} from "@tedix/db/core-store/work-change";
import {
	announceCoreChanges,
	subscribeConversationToWork,
} from "./services/work-change-signal";

// Writes throughout this Worker wake Work Item and workspace waiters.
installCoreChangeSink((changes) =>
	announceCoreChanges(workerEnv, changes, waitUntil),
);

// Durable Objects (wrangler.jsonc durable_objects bindings) must be exported
// as concrete classes at startup; their import graph is the eager floor.
// KERNEL binding → KernelDOv4 (migration v9 force-restart rename; the
// conceptual `KernelDO` survives as a type alias in kernel-do.ts).
export { KernelDOv4 } from "./kernel/kernel-do";
export { KernelVoiceDO } from "./kernel/kernel-voice-do";
export { KernelVoiceInputDO } from "./kernel/kernel-voice-input-do";
// Bound as MACHINE_CONNECTIONS where an installation has the connection
// service; without the binding the class is exported and never used.
export { MachineConnectionDO } from "./services/machine-connection-do";
// Export router type for typed client generation
export type { ApiRouter } from "./rpc/routers/index";

type AppModule = typeof import("./worker-app");

let appModule: Promise<AppModule> | undefined;
const loadApp = (): Promise<AppModule> => {
	appModule ??= import("./worker-app");
	return appModule;
};

function firstCoreQueryTimingStart(method: string, pathname: string) {
	return method === "POST" &&
		(pathname === "/rpc/tedis/get" ||
			pathname === "/rpc/tedis/listRuntimeMetaBySlugs" ||
			pathname === "/rpc/cognitiveRuntime/recordEvent")
		? Date.now()
		: undefined;
}

function isWorkAttemptHeartbeat(method: string, pathname: string) {
	// Heartbeat awaits the lease write. Request waitUntil work is tracked.
	return method === "POST" && pathname === "/rpc/workItems/heartbeatAttempt";
}

/**
 * Gateway reads whose handlers await every query and schedule background work
 * only through the tracked context. Their Postgres client closes once tracked
 * work settles, without the grace for untracked work: that 250 ms was most of
 * each call's Worker wall time (skills p50 310 ms with a 33 ms handler;
 * session auth p50 357 ms, 15 Dec). The MCP grant check runs on nearly every
 * Connect request; its only deferred write goes through the tracked `waitUntil`.
 */
const NO_CLOSE_GRACE_RPC_PATHS: ReadonlySet<string> = new Set([
	"/rpc/organizations/verifyMultiOrgMcpGrant",
	"/rpc/skills/listByApp",
	"/rpc/skills/listSummariesByApps",
	"/rpc/externalAgentIdentity/resolveSessionAuth",
]);

async function serveFetch(
	request: Request,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	const { pathname } = new URL(request.url);
	const firstQueryTimingStart = firstCoreQueryTimingStart(
		request.method,
		pathname,
	);
	if (pathname === "/release-manifest.json") {
		const headers = { "Cache-Control": "no-store" };
		if (request.method !== "GET")
			return new Response(null, {
				status: 405,
				headers: { ...headers, Allow: "GET" },
			});
		const manifest = releaseManifest({
			repository: env.RELEASE_REPOSITORY,
			commitSha: env.GIT_SHA,
			surface: "api",
			deploymentRunId: env.SHIP_RUN_ID,
		});
		return Response.json(
			manifest ?? { error: "Release metadata is unavailable" },
			{ status: manifest ? 200 : 503, headers },
		);
	}
	// Report schema readiness without evaluating the app graph. The separate
	// /health/skill-runtime route still checks the runtime service binding.
	if (request.method === "GET" && pathname === "/health") {
		const issue = await postgresSchemaIssue(env, ctx);
		// deployedSha is the unauthenticated answer to "is my commit live".
		// Deploy job conclusions are not: a superseded deploy exits 0 having
		// shipped nothing, so green means "ran", not "shipped".
		return Response.json(
			{
				status: issue ? "error" : "ok",
				service: "api",
				deployedSha: String(env.GIT_SHA || "unknown"),
				timestamp: new Date().toISOString(),
				...(env.CORE_STORE === "postgres" && {
					requiredMigration: latestRequiredCoreMigration,
				}),
				...issue,
			},
			{ status: issue ? 503 : 200, headers: { "Cache-Control": "no-store" } },
		);
	}
	// Start evaluating the app while the schema check waits on Postgres.
	const appReady = loadApp();
	appReady.catch(() => {});
	const [
		{ withD1Ledger },
		{ withCoreStore, trackCoreStoreWork, TRACKED_CLOSE_DELAY_MS },
	] = await Promise.all([
		import("@tedix/db/slow-query"),
		import("@tedix/db/core-store/scope"),
	]);
	return withD1Ledger(
		`${request.method} ${pathname}`,
		() =>
			withCoreStore(
				env,
				async () => {
					// Inside the scope, the check shares the request's connection.
					const [issue, { default: handlers }] = await Promise.all([
						postgresSchemaIssue(env, ctx),
						appReady,
					]);
					if (issue) return Response.json(issue, { status: 503 });
					return handlers.fetch(request, env, tracked(ctx, trackCoreStoreWork));
				},
				(promise) => ctx.waitUntil(promise),
				// Tedi reads and runtime events schedule background work only through the
				// tracked context.
				firstQueryTimingStart !== undefined ||
					isWorkAttemptHeartbeat(request.method, pathname) ||
					NO_CLOSE_GRACE_RPC_PATHS.has(pathname)
					? 0
					: TRACKED_CLOSE_DELAY_MS,
				`${request.method} ${pathname}`,
				false,
				firstQueryTimingStart,
			),
		{
			maxInFlight: 6,
			analytics: { sink: env.D1_REQUESTS, worker: "tedix-api" },
		},
	);
}

/**
 * Service-binding ingress. Internal callers bind with
 * `"entrypoint": "InternalEntrypoint"`; the internet reaches only the default
 * export, which strips the `X-Service-Binding` marker, so binding trust is
 * unreachable from a public request.
 */
export class InternalEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
	async saveWorkstationLeaseRefs(
		input: Parameters<
			WorkstationLeasePayloadStore["saveWorkstationLeaseRefs"]
		>[0],
	) {
		if (this.env.ORGANIZATION_INTERACTION_PILOT !== input.orgId) return null;
		const { organizationMachinePilot } =
			await import("./services/organization-machine");
		return organizationMachinePilot(
			this.env,
			input.orgId,
		)!.saveWorkstationLeaseRefs(input);
	}

	async readWorkstationLeaseRefs(
		input: Parameters<
			WorkstationLeasePayloadStore["readWorkstationLeaseRefs"]
		>[0],
	) {
		const { organizationMachinePilot } =
			await import("./services/organization-machine");
		const pilot = organizationMachinePilot(this.env, input.orgId);
		if (!pilot) throw new Error("Workstation lease payload store unavailable");
		return pilot.readWorkstationLeaseRefs(input);
	}

	async syncWorkstationLease(input: { orgId: string; leaseId: string }) {
		if (this.env.ORGANIZATION_INTERACTION_PILOT !== input.orgId) return;
		const { organizationMachinePilot } =
			await import("./services/organization-machine");
		await organizationMachinePilot(
			this.env,
			input.orgId,
		)?.organizationWorkstationLeaseSync(input);
	}

	async announceCoreChanges(changes: CoreChange[]): Promise<void> {
		announceCoreChanges(this.env, changes, (promise) =>
			this.ctx.waitUntil(promise),
		);
	}

	async enqueueApiKeyUsage(key: { id: string; organizationId: string }) {
		const { enqueueApiKeyUsage } =
			await import("./services/request-write-queue");
		await enqueueApiKeyUsage(this.env, key);
	}

	async reserveRuntimeVoice(
		input: import("@tedix/voice/billing").RuntimeVoiceAdmission,
	): Promise<import("@tedix/voice/billing").RuntimeVoiceAdmissionResult> {
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		return withCoreStore(
			this.env,
			() => this.reserveRuntimeVoiceInner(input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private async reserveRuntimeVoiceInner(
		input: import("@tedix/voice/billing").RuntimeVoiceAdmission,
	): Promise<import("@tedix/voice/billing").RuntimeVoiceAdmissionResult> {
		const { admitVoiceRoute, VoiceCreditRefusal } =
			await import("./services/voice-billing");
		try {
			const admitted = await admitVoiceRoute(
				this.env,
				{ ...input, source: "operator" },
				input.request,
			);
			return admitted ?? { route: null };
		} catch (error) {
			if (!(error instanceof VoiceCreditRefusal)) throw error;
			return { refusal: { code: error.code, message: error.message } };
		}
	}

	async finishRuntimeVoice(
		input: import("@tedix/voice/billing").RuntimeVoiceCompletion,
	) {
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		return withCoreStore(
			this.env,
			async () => {
				const { finishVoiceUsage } = await import("./services/voice-billing");
				await finishVoiceUsage(this.env, input);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/**
	 * Call-cost telemetry for ledger writers without an Analytics Engine
	 * binding (skill-runtime's outbound proxy, the CMS image workflow). They
	 * write `tedi_call_costs` directly; this emits the matching AE datapoints
	 * so the platform spend views still see those calls.
	 */
	async recordCallCostTelemetry(
		points: import("@tedix/api-contract/schemas/call-cost-analytics").CallCostAnalyticsEvent[],
	): Promise<void> {
		const { emitCallCostDataPoints } =
			await import("./lib/analytics-engine-call-costs");
		emitCallCostDataPoints(this.env.D1_REQUESTS, points.slice(0, 100));
	}

	/**
	 * Who pays a skill's Google model call (skill-runtime's outbound proxy):
	 * the organization's own Google key from Providers, or Tedix's Vertex
	 * project. An own key's value comes back only over this binding.
	 */
	async admitSkillMediaProvider(
		input: import("@tedix/api-contract/schemas/skill-media-provider").SkillMediaProviderAdmissionInput,
	): Promise<
		import("@tedix/api-contract/schemas/skill-media-provider").SkillMediaProviderAdmission
	> {
		const { withCoreStore, coreDb } =
			await import("@tedix/db/core-store/scope");
		const { admitSkillMediaProvider } =
			await import("./services/skill-media-provider");
		return withCoreStore(
			this.env,
			() =>
				admitSkillMediaProvider(
					coreDb(this.env),
					this.env.SECRETS_MASTER_KEY,
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/** Ledger row of a skill call the organization's own Google key paid. */
	async recordSkillMediaKeyUsage(
		usage: import("@tedix/api-contract/schemas/skill-media-provider").SkillMediaKeyUsage,
	): Promise<void> {
		const { withCoreStore, coreDb } =
			await import("@tedix/db/core-store/scope");
		const { recordSkillMediaKeyUsage } =
			await import("./services/skill-media-provider");
		await withCoreStore(
			this.env,
			() =>
				recordSkillMediaKeyUsage(coreDb(this.env), this.env.D1_REQUESTS, usage),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	override async fetch(request: Request): Promise<Response> {
		const { pathname } = new URL(request.url);
		const catalogDetail =
			request.method === "POST" && pathname === "/rpc/catalog/getBySlug";
		const firstQueryTimingStart = catalogDetail
			? Date.now()
			: firstCoreQueryTimingStart(request.method, pathname);
		if (
			(request.method === "GET" && pathname === "/health") ||
			pathname === "/release-manifest.json"
		)
			return serveFetch(request, this.env, this.ctx);
		// Evaluate the app while the schema check waits on Postgres.
		if (!pathname.startsWith("/__internal/")) loadApp().catch(() => {});
		const { withCoreStore, trackCoreStoreWork, TRACKED_CLOSE_DELAY_MS } =
			await import("@tedix/db/core-store/scope");
		const ctx = tracked(this.ctx, trackCoreStoreWork);
		return withCoreStore(
			this.env,
			async () => {
				// Inside the scope, the check shares the request's connection.
				const issue = await postgresSchemaIssue(this.env, this.ctx);
				if (issue) return Response.json(issue, { status: 503 });
				return this.serveInternalFetch(request, ctx);
			},
			(promise) => this.ctx.waitUntil(promise),
			// Catalog details, Tedi reads and runtime events schedule background work
			// only through the tracked context.
			firstQueryTimingStart !== undefined ||
				isWorkAttemptHeartbeat(request.method, pathname) ||
				NO_CLOSE_GRACE_RPC_PATHS.has(pathname)
				? 0
				: TRACKED_CLOSE_DELAY_MS,
			`internal ${request.method} ${pathname}`,
			false,
			firstQueryTimingStart,
		);
	}

	private async serveInternalFetch(
		request: Request,
		ctx: ExecutionContext,
	): Promise<Response> {
		if (
			new URL(request.url).pathname === "/__internal/identity-cache/invalidate"
		) {
			return import("./services/identity-cache-invalidation").then(
				({ invalidateIdentityCache }) =>
					invalidateIdentityCache(request, this.env),
			);
		}
		if (
			new URL(request.url).pathname ===
			"/__internal/repository-candidate-access"
		) {
			return import("./services/work-repository-candidate-access").then(
				({ repositoryCandidateAccess }) =>
					repositoryCandidateAccess(request, this.env),
			);
		}
		if (new URL(request.url).pathname === "/__internal/desktop-sign-in-code") {
			return import("./services/desktop-sign-in-code").then(
				({ desktopSignInCode }) => desktopSignInCode(request, this.env),
			);
		}
		if (
			new URL(request.url).pathname === "/__internal/workspace-session-access"
		) {
			return import("./services/os-workspace-session-access").then(
				({ workspaceSessionAccess }) =>
					workspaceSessionAccess(request, this.env),
			);
		}
		return serveFetch(request, this.env, ctx);
	}
}

/** Dedicated RPC capability for the workspace store; no public HTTP route. */
export class WorkspaceConnectionsEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
	async announceCoreChanges(changes: CoreChange[]): Promise<void> {
		announceCoreChanges(this.env, changes, (promise) =>
			this.ctx.waitUntil(promise),
		);
	}

	subscribeConversationToWork(
		link: import("@tedix/api-contract/schemas/workspace-work-chat").ConversationWorkLink,
	): Promise<void> {
		return subscribeConversationToWork(this.env, link);
	}

	private withStore<T>(fn: () => T | Promise<T>): Promise<T> {
		return import("@tedix/db/core-store/scope").then(({ withCoreStore }) =>
			withCoreStore(this.env, fn, (promise) => this.ctx.waitUntil(promise)),
		);
	}

	async pushWorkspaceActivity(scope: {
		organizationId: string;
		workspaceId: string;
	}) {
		return this.withStore(async () => {
			const [{ coreDb, coreQueryDb }, { pushWaitingWorkspaceApprovals }] =
				await Promise.all([
					import("@tedix/db/core-store/scope"),
					import("./services/workspace-approval-push"),
				]);
			return pushWaitingWorkspaceApprovals(
				{ db: coreDb(this.env), env: this.env },
				coreQueryDb(this.env),
				Date.now(),
				scope,
			);
		});
	}

	async availableConnections(
		input: import("@tedix/api-contract/schemas/workspace-available-connections").WorkspaceConnectionDiscoveryInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-available-connections").AvailableWorkspaceConnection[]
	> {
		return this.withStore(async () => {
			const { readAvailableWorkspaceConnections } =
				await import("./services/workspace-available-connections");
			return readAvailableWorkspaceConnections(this.env, input);
		});
	}

	async readLinkedAccount(
		input: import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionReadInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionReadResult
	> {
		return this.withStore(async () => {
			const { readLinkedWorkspaceAccount } =
				await import("./services/workspace-connection-read");
			return readLinkedWorkspaceAccount(this.env, input);
		});
	}

	async readLinkedDrive(
		input: import("@tedix/api-contract/schemas/os-workspace-resources").WorkspaceChatDriveInput,
	): Promise<
		import("@tedix/api-contract/schemas/os-workspace-resources").WorkspaceChatDriveResult
	> {
		return this.withStore(async () => {
			const { readWorkspaceChatDrive } =
				await import("./services/workspace-chat-drive");
			return readWorkspaceChatDrive(this.env, input);
		});
	}

	/**
	 * Reserve credits for one workspace chat model call, on the same path the
	 * kernel and the tedi runtime use. Only the workspace object binds this
	 * entrypoint.
	 */
	async authorizeWorkspaceInference(
		input: import("@tedix/api-contract/schemas/runtime-entitlements").AuthorizeWorkspaceInferenceInput,
	): Promise<
		import("@tedix/api-contract/schemas/runtime-entitlements").AuthorizeRuntimeInferenceResponse
	> {
		return this.withStore(async () => {
			const [{ AuthorizeWorkspaceInferenceInputSchema }, { coreDb }] =
				await Promise.all([
					import("@tedix/api-contract/schemas/runtime-entitlements"),
					import("@tedix/db/core-store/scope"),
				]);
			const { authorizeWorkspaceInference } =
				await import("./services/workspace-inference-admission");
			return authorizeWorkspaceInference({
				db: coreDb(this.env),
				env: this.env,
				request: AuthorizeWorkspaceInferenceInputSchema.parse(input),
			});
		});
	}

	/** Generate for an active CMS site through its organization's Providers. */
	async generateCmsModel(
		input: import("@tedix/api-contract/schemas/cms-generation").CmsGenerationInput,
	): Promise<
		import("@tedix/api-contract/schemas/cms-generation").CmsGenerationResult
	> {
		return this.withStore(async () => {
			const { generateCmsModel } = await import("./services/cms-generation");
			return generateCmsModel(this.env, input);
		});
	}

	/** Record the usage of a workspace chat call to the organization's own gateway. */
	async recordGatewayUsage(
		input: import("@tedix/api-contract/schemas/runtime-entitlements").RecordGatewayUsageInput,
	): Promise<{ recorded: boolean }> {
		return this.withStore(async () => {
			const { RecordGatewayUsageInputSchema } =
				await import("@tedix/api-contract/schemas/runtime-entitlements");
			const { recordGatewayUsage } = await import("./services/gateway-usage");
			return recordGatewayUsage(
				this.env,
				RecordGatewayUsageInputSchema.parse(input),
			);
		});
	}

	/** Record the usage of a workspace chat call an own Workers AI key paid. */
	async recordProviderKeyUsage(
		input: import("@tedix/api-contract/schemas/runtime-entitlements").RecordProviderKeyUsageInput,
	): Promise<{ recorded: boolean }> {
		return this.withStore(async () => {
			const [{ RecordProviderKeyUsageInputSchema }, { coreDb }] =
				await Promise.all([
					import("@tedix/api-contract/schemas/runtime-entitlements"),
					import("@tedix/db/core-store/scope"),
				]);
			const { recordProviderKeyUsage } =
				await import("./services/provider-key-usage");
			return recordProviderKeyUsage({
				db: coreDb(this.env),
				env: this.env,
				request: RecordProviderKeyUsageInputSchema.parse(input),
			});
		});
	}

	/**
	 * Admit a CMS tenant's AI Search upload or query before the CMS runtime
	 * sends it: the site's organization pays, its residency and caps apply,
	 * and a refusal throws before any content leaves.
	 */
	async admitCmsAiSearch(
		input: import("@tedix/api-contract/schemas/retrieval-admission").CmsAiSearchAdmissionInput,
	): Promise<
		import("@tedix/api-contract/schemas/retrieval-admission").CmsAiSearchAdmission
	> {
		return this.withStore(async () => {
			const [
				{ CmsAiSearchAdmissionInputSchema },
				{ coreDb },
				{ getCmsSiteById },
			] = await Promise.all([
				import("@tedix/api-contract/schemas/retrieval-admission"),
				import("@tedix/db/core-store/scope"),
				import("@tedix/db/queries/cms-sites"),
			]);
			const request = CmsAiSearchAdmissionInputSchema.parse(input);
			const site = await getCmsSiteById(coreDb(this.env), request.siteId);
			if (!site?.organizationId)
				throw new Error(
					"AI Search needs the CMS site's organization. No model request was sent.",
				);
			const { admitRetrievalCall, retrievalTokenEstimate } =
				await import("./services/retrieval-model-admission");
			const { AI_SEARCH_EMBEDDING_MODEL } =
				await import("@tedix/api-contract/schemas/retrieval-models");
			const surface =
				request.operation === "index"
					? ("cms_ai_search_index" as const)
					: ("cms_ai_search_query" as const);
			const admission = await admitRetrievalCall(this.env, {
				organizationId: site.organizationId,
				surface,
				model: AI_SEARCH_EMBEDDING_MODEL,
				inputTokens: retrievalTokenEstimate(request.inputCharacters),
				tedixAccountOnly: true,
			});
			return {
				organizationId: admission.organizationId,
				surface,
				model: admission.model,
				payer: "tedix",
				executionId: admission.executionId,
				billingReservationId: admission.billingReservationId,
			};
		});
	}

	/** Record what an admitted CMS AI Search call used, or return its hold. */
	async recordCmsAiSearchUsage(
		input: import("@tedix/api-contract/schemas/retrieval-admission").RecordCmsAiSearchUsageInput,
	): Promise<void> {
		return this.withStore(async () => {
			const [{ RecordCmsAiSearchUsageInputSchema }, { coreDb }] =
				await Promise.all([
					import("@tedix/api-contract/schemas/retrieval-admission"),
					import("@tedix/db/core-store/scope"),
				]);
			const request = RecordCmsAiSearchUsageInputSchema.parse(input);
			const { recordRetrievalUsage, retrievalTokenEstimate } =
				await import("./services/retrieval-model-admission");
			await recordRetrievalUsage(
				coreDb(this.env),
				this.env,
				{ ...request.admission, ownKey: null },
				{
					sent: request.sent,
					inputTokens: retrievalTokenEstimate(request.inputCharacters),
					callDurationMs: request.callDurationMs,
				},
			);
		});
	}

	/** Return the hold of a workspace chat call that never used it. */
	async releaseInferenceReservation(
		input: import("@tedix/api-contract/schemas/runtime-entitlements").ReleaseInferenceReservationInput,
	): Promise<{ released: boolean }> {
		return this.withStore(async () => {
			const [{ ReleaseInferenceReservationInputSchema }, { coreDb }] =
				await Promise.all([
					import("@tedix/api-contract/schemas/runtime-entitlements"),
					import("@tedix/db/core-store/scope"),
				]);
			const { releaseInferenceReservation } =
				await import("./services/workspace-inference-admission");
			return releaseInferenceReservation({
				db: coreDb(this.env),
				wallet: (await import("./lib/wallet-rpc")).walletRpc(this.env),
				request: ReleaseInferenceReservationInputSchema.parse(input),
			});
		});
	}

	/** Record a person's tray decision on a held linked-account read. */
	async decideLinkedAccountApproval(
		input: import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionDecisionInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionDecisionResult
	> {
		return this.withStore(async () => {
			const { decideLinkedWorkspaceAccountApproval } =
				await import("./services/workspace-connection-read");
			return decideLinkedWorkspaceAccountApproval(this.env, input);
		});
	}

	/**
	 * List the organization's machines, queue a tool call for one, or read a
	 * call, for the person who sent a workspace chat turn.
	 */
	async useMachine(
		input: import("@tedix/api-contract/schemas/workspace-machine").WorkspaceMachineInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-machine").WorkspaceMachineResult
	> {
		return this.withStore(async () => {
			const { useWorkspaceMachine } =
				await import("./services/workspace-machine");
			return useWorkspaceMachine(this.env, input);
		});
	}

	/** Offer local models, queue a turn on the sender's computer, or read its answer. */
	async useRunnerChatTurn(
		input: import("@tedix/api-contract/schemas/runner-chat-turn").RunnerChatTurnInput,
	): Promise<
		import("@tedix/api-contract/schemas/runner-chat-turn").RunnerChatTurnResult
	> {
		return this.withStore(async () => {
			const { useRunnerChatTurn } =
				await import("./services/workspace-runner-turn");
			return useRunnerChatTurn(this.env, input);
		});
	}

	/** Publish the sender's conversation draft through the app author procedures. */
	async publishWorkspaceAppDraft(
		input: import("@tedix/api-contract/schemas/workspace-app-draft").WorkspacePublishAppDraft,
	) {
		return this.withStore(async () => {
			const { publishWorkspaceAppDraft } =
				await import("./services/workspace-app-draft");
			return publishWorkspaceAppDraft(this.env, input);
		});
	}

	/** Discard the sender's conversation draft through the card's procedure. */
	async discardWorkspaceAppDraft(
		input: import("@tedix/api-contract/schemas/workspace-app-draft").WorkspaceDiscardAppDraft,
	) {
		return this.withStore(async () => {
			const { discardWorkspaceAppDraft } =
				await import("./services/workspace-app-draft");
			return discardWorkspaceAppDraft(this.env, input);
		});
	}

	/** Run the same file actions available to workspace authors in OS. */
	async workspaceFileAction(
		input: import("@tedix/api-contract/schemas/workspace-file-action").WorkspaceFileRequest,
	) {
		return this.withStore(async () => {
			const { workspaceFileAction } =
				await import("./services/workspace-file-action");
			return workspaceFileAction(this.env, input);
		});
	}

	/** List an app's declared steps as the person who sent the turn. */
	async listWorkspaceAppOperations(
		input: import("@tedix/api-contract/schemas/workspace-app-operation").WorkspaceListAppOperations,
	) {
		return this.withStore(async () => {
			const { listWorkspaceAppOperations } =
				await import("./services/workspace-app-operation");
			return listWorkspaceAppOperations(this.env, input);
		});
	}

	/** Run one declared app step as the person who sent the turn. */
	async runWorkspaceAppOperation(
		input: import("@tedix/api-contract/schemas/workspace-app-operation").WorkspaceRunAppOperation,
	) {
		return this.withStore(async () => {
			const { runWorkspaceAppOperation } =
				await import("./services/workspace-app-operation");
			return runWorkspaceAppOperation(this.env, input);
		});
	}

	/** List the sender's open Work requests or apply their approved answer. */
	async workspaceWorkInbox(
		input: import("@tedix/api-contract/schemas/workspace-work-inbox").WorkspaceWorkInboxInput,
	) {
		return this.withStore(async () => {
			const { workspaceWorkInbox } =
				await import("./rpc/routers/work-interactions-delegation");
			return workspaceWorkInbox(this.env, input, (promise) =>
				this.ctx.waitUntil(promise),
			);
		});
	}

	/** The workspaces the sender may move this chat to. */
	async listChatDestinations(
		input: import("@tedix/api-contract/schemas/workspace-chat-destinations").WorkspaceChatDestinationsInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-chat-destinations").WorkspaceChatDestinationsResult
	> {
		return this.withStore(async () => {
			const { listWorkspaceChatDestinations } =
				await import("./services/workspace-chat-destinations");
			return listWorkspaceChatDestinations(this.env, input);
		});
	}

	/** Read personal memory only in a workspace nobody but the sender can open. */
	async readPersonMemory(
		input: import("@tedix/api-contract/schemas/workspace-person-memory").WorkspacePersonMemoryInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-person-memory").WorkspacePersonMemoryResult
	> {
		return this.withStore(async () => {
			const { readWorkspacePersonMemory } =
				await import("./services/workspace-person-memory");
			return readWorkspacePersonMemory(this.env, input);
		});
	}
}

/** Only the MCP Worker is configured to bind this service capability. */
export class McpEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
	override fetch(request: Request): Promise<Response> {
		bindMcpServicePrincipal(request);
		// This append only enqueues. Skip loading the general API and waiting
		// on Postgres schema readiness for a write that uses neither.
		if (
			request.method === "POST" &&
			new URL(request.url).pathname === "/rpc/audit/appendChangeRecord" &&
			this.env.CORE_WRITE_FREEZE !== "1"
		) {
			return import("./rpc/gateway-change-record-append").then(
				({ serveGatewayChangeRecordAppend }) =>
					serveGatewayChangeRecordAppend(request, this.env),
			);
		}
		return serveFetch(request, this.env, this.ctx);
	}
}

/** Cron work, inside the D1 query ledger; runs where placed-relay.ts sends it. */
async function runScheduled(
	controller: ScheduledController,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<void> {
	const [
		{ default: handlers },
		{ withD1Ledger },
		{ withCoreStore, trackCoreStoreWork, TRACKED_CLOSE_DELAY_MS },
	] = await Promise.all([
		loadApp(),
		import("@tedix/db/slow-query"),
		import("@tedix/db/core-store/scope"),
	]);
	// D1 allows six simultaneous connections; all job clients share this budget.
	await withD1Ledger(
		`cron ${controller.cron}`,
		() =>
			withCoreStore(
				env,
				() =>
					handlers.scheduled(controller, env, tracked(ctx, trackCoreStoreWork)),
				(promise) => ctx.waitUntil(promise),
				TRACKED_CLOSE_DELAY_MS,
			),
		{
			maxInFlight: 6,
			analytics: { sink: env.D1_REQUESTS, worker: "tedix-api" },
		},
	);
}

/** Queue work, inside the D1 query ledger; runs where placed-relay.ts sends it. */
async function runQueue(
	batch: { queue: string; messages: readonly unknown[] },
	env: CloudflareEnv,
	ctx: { waitUntil: (p: Promise<unknown>) => void },
): Promise<void> {
	const [
		{ default: handlers },
		{ withD1Ledger },
		{ withCoreStore, trackCoreStoreWork, TRACKED_CLOSE_DELAY_MS },
	] = await Promise.all([
		loadApp(),
		import("@tedix/db/slow-query"),
		import("@tedix/db/core-store/scope"),
	]);
	await withD1Ledger(
		`queue ${batch.queue}`,
		() =>
			withCoreStore(
				env,
				() => handlers.queue(batch, env, tracked(ctx, trackCoreStoreWork)),
				(promise) => ctx.waitUntil(promise),
				TRACKED_CLOSE_DELAY_MS,
			),
		{
			maxInFlight: 6,
			analytics: { sink: env.D1_REQUESTS, worker: "tedix-api" },
		},
	);
}

/**
 * Runs cron events and queue batches near D1 for `placed-relay.ts`: one of
 * PLACED_JOB_RUNNERS named objects created with a Western Europe location
 * hint. It stores nothing and only this Worker can reach it.
 */
export class PlacedJobRunner extends DurableObject<CloudflareEnv> {
	override async fetch(request: Request): Promise<Response> {
		const kind = jobKind(request);
		if (!kind) return new Response("Unknown job", { status: 404 });
		console.log(
			JSON.stringify({
				_tr: "placed_job",
				kind,
				colo: isolateColo() ?? "pending",
			}),
		);
		return serveRelay(kind, request, this.env, {
			scheduled: runScheduled,
			queue: runQueue,
		});
	}
}

export default {
	fetch(
		request: Request,
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<Response> {
		return serveFetch(stripServiceBindingMarker(request), env, ctx);
	},
	async scheduled(
		controller: ScheduledController,
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<void> {
		await runScheduledPlaced(controller, env, ctx, runScheduled);
	},
	async queue(
		batch: Parameters<typeof runQueuePlaced>[0],
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<void> {
		await runQueuePlaced(batch, env, ctx, runQueue);
	},
};

// =============================================================================
// LAZY WORKFLOW SHIMS (wrangler.jsonc workflows bindings)
// =============================================================================
// The Workflows engine instantiates the exported class with (ctx, env) and
// calls `run(event, step)`. None of the implementations define custom
// constructors or extra engine-facing methods, so delegating `run` to a
// dynamically imported instance is behavior-preserving while keeping the
// workflow module graphs off the startup path.

type WorkflowImplClass = new (
	ctx: ExecutionContext,
	env: CloudflareEnv,
) => {
	run(event: never, step: WorkflowStep): Promise<unknown>;
};

abstract class LazyWorkflow extends WorkflowEntrypoint<CloudflareEnv> {
	protected abstract loadImpl(): Promise<WorkflowImplClass>;

	override async run(
		event: Readonly<WorkflowEvent<unknown>>,
		step: WorkflowStep,
	): Promise<unknown> {
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		return withCoreStore(
			this.env,
			async () => {
				const Impl = await this.loadImpl();
				return new Impl(this.ctx, this.env).run(event as never, step);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
}

export class ApprovalWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/approval-workflow");
		return m.ApprovalWorkflow as unknown as WorkflowImplClass;
	}
}
export class CatalogDriftWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/catalog-drift-workflow");
		return m.CatalogDriftWorkflow as unknown as WorkflowImplClass;
	}
}
export class CatalogIntegrityWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/catalog-integrity-workflow");
		return m.CatalogIntegrityWorkflow as unknown as WorkflowImplClass;
	}
}
export class CatalogSyncWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/catalog-sync-workflow");
		return m.CatalogSyncWorkflow as unknown as WorkflowImplClass;
	}
}
export class ContentIngestionWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/content-ingestion");
		return m.ContentIngestionWorkflow as unknown as WorkflowImplClass;
	}
}
export class ContentSyncWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/content-sync");
		return m.ContentSyncWorkflow as unknown as WorkflowImplClass;
	}
}
export class CmsDeprovisionWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/cms-deprovision-workflow");
		return m.CmsDeprovisionWorkflow as unknown as WorkflowImplClass;
	}
}
export class GraphProjectionDrainWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/graph-projection-drain-workflow");
		return m.GraphProjectionDrainWorkflow as unknown as WorkflowImplClass;
	}
}
export class GraphGdsRefreshWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/graph-gds-refresh-workflow");
		return m.GraphGdsRefreshWorkflow as unknown as WorkflowImplClass;
	}
}
export class KernelGoalLoopWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/kernel-goal-loop-workflow");
		return m.KernelGoalLoopWorkflow as unknown as WorkflowImplClass;
	}
}
export class McpEvalWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/mcp-eval-workflow");
		return m.McpEvalWorkflow as unknown as WorkflowImplClass;
	}
}
export class McpScanWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/mcp-scan-workflow");
		return m.McpScanWorkflow as unknown as WorkflowImplClass;
	}
}
export class MemoryReflectionWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/memory-reflection-workflow");
		return m.MemoryReflectionWorkflow as unknown as WorkflowImplClass;
	}
}
export class OpenApiSyncWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/openapi-sync-workflow");
		return m.OpenApiSyncWorkflow as unknown as WorkflowImplClass;
	}
}
export class TediMcpAccessHealthWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/tedi-mcp-access-health-workflow");
		return m.TediMcpAccessHealthWorkflow as unknown as WorkflowImplClass;
	}
}
export class ToolSchemaSyncWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/tool-schema-sync-workflow");
		return m.ToolSchemaSyncWorkflow as unknown as WorkflowImplClass;
	}
}
export class McpToolTestWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/tool-test-workflow");
		return m.McpToolTestWorkflow as unknown as WorkflowImplClass;
	}
}

/**
 * The same execution context, with waitUntil work also registered on the
 * request's core-store scope so its Postgres client stays open until that
 * work settles.
 */
function tracked<C extends { waitUntil(promise: Promise<unknown>): void }>(
	ctx: C,
	track: (promise: Promise<unknown>) => void,
): C {
	return new Proxy(ctx, {
		get(target, key) {
			if (key === "waitUntil")
				return (promise: Promise<unknown>) => {
					track(promise);
					target.waitUntil(promise);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
