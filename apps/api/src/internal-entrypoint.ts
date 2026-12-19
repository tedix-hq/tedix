import { WorkerEntrypoint } from "cloudflare:workers";
import type { CoreChange } from "@tedix/db/core-store/work-change";
import type { WorkstationLeasePayloadStore } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import { postgresSchemaIssue } from "./core-schema";
import { announceCoreChanges } from "./services/work-change-signal";
import { loadApp, tracked } from "./worker-dispatch";
import {
	firstCoreQueryTimingStart,
	isWorkAttemptHeartbeat,
	NO_CLOSE_GRACE_RPC_PATHS,
	serveFetch,
} from "./worker-fetch";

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

	/** Lets tedi-runtime reuse this Worker's KV-shared organization storage fence. */
	async organizationStorageWriteDeadline(organizationId: string) {
		const { organizationStorageWriteDeadline } =
			await import("./services/organization-storage-write");
		return organizationStorageWriteDeadline(organizationId);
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
		const { admitVoiceRoute } = await import("./services/voice-routes");
		const { VoiceCreditRefusal } =
			await import("./services/voice-credit-pricing");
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
				const { finishVoiceUsage } = await import("./services/voice-usage");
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
