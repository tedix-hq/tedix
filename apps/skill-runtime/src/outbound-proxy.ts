/**
 * Platform outbound credential-injection proxy for `network: true` skill
 * workflows.
 *
 * Skill workflows that declare `capabilities.network: true` are loaded with a
 * Worker Loader `globalOutbound` set to a stub of this entrypoint instead of
 * the raw default outbound. Every `fetch()` the tenant code makes flows
 * through {@link OutboundProxy.fetch}, which injects the platform-managed API
 * key for recognized provider hosts before forwarding the request upstream.
 *
 * Why a proxy rather than handing the key to tenant code:
 *
 *  - The Cloudflare `dynamic-workflows` guidance is explicit that the
 *    dispatcher envelope (metadata + params) is *persisted* and readable via
 *    `instance.status()`, so secrets must never travel in it
 *    (https://blog.cloudflare.com/dynamic-workflows/ — "treat the metadata as
 *    a routing hint, not as authorization … Don't put secrets in there").
 *  - The key lives only in this entrypoint's `ctx.props`, which runs in the
 *    dispatcher Worker (loader-side). The tenant isolate receives a Fetcher
 *    RPC stub, never the raw secret — the same pattern the tedi runtime uses
 *    when its `TediSandbox` injects Azure `api-key` headers at the Worker
 *    layer (see CLAUDE.md "Outbound HTTP interception"). Key rotation takes
 *    effect on the next run with no tenant code change.
 *
 * Injection is host-scoped: only allow-listed provider hosts receive a
 * credential header. Any other host the tenant reaches is forwarded
 * unmodified (the skill already opted into `network: true`), so this proxy
 * never leaks a platform key to an arbitrary destination.
 *
 * Who pays a Google model call comes from the organization's Providers
 * (apps/api `admitSkillMediaProvider`): its own Google key runs the call on
 * the Gemini API and is recorded against that key; otherwise Tedix's Vertex
 * project runs it, under the platform Vertex budget and ledger.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import type { SkillRuntimeEnv } from "./env";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { DbQueryClient } from "@tedix/db/query-client";
import { isVertexHost } from "./vertex-host";
import {
	priceVertexFlashImage,
	VERTEX_FLASH_IMAGE_MODEL,
} from "./vertex-image-pricing";
import { hostMatches, fetchHttpOnly } from "./outbound-helpers";
import {
	verifyProductKeyframeGate,
	generateAndJudgeProductKeyframes,
} from "./outbound-provider-keyframe-handlers";
import {
	generateWorkspaceImage,
	WORKSPACE_IMAGE_PATH,
} from "./outbound-provider-image-handlers";
import {
	submitVertexVeoBackground,
	submitVertexVeoReferenceAssets,
	submitVertexVeoKeyframes,
} from "./outbound-provider-veo-submit-handlers";
import { importOrPollVertexVeo } from "./outbound-provider-veo-import-handlers";
import {
	judgeVideoRender,
	handleGoogleRequest,
} from "./outbound-provider-handlers";
import type {
	VertexCallMeta,
	OutboundProviderHost,
} from "./outbound-provider-google-host";
import type { GoogleRoute, TenantGoogleRoute } from "./google-provider-route";
import type {
	SkillMediaKeyUsage,
	SkillMediaProviderAdmission,
	SkillMediaProviderAdmissionInput,
} from "@tedix/api-contract/schemas/skill-media-provider";
import {
	buildVertexCallCostRow,
	getProviderSpendWindowTotals,
	insertCallCosts,
	type VertexCallCostInput,
} from "@tedix/db/queries/tedi-usage";
import {
	callCostAnalyticsEvent,
	type CallCostAnalyticsEvent,
} from "@tedix/api-contract/schemas/call-cost-analytics";
import { resolveDirectProviderUsagePrice } from "@tedix/db/queries/billing/provider-usage-prices";
import {
	assertVertexBudgetAllowed,
	evaluateVertexDailyBudget,
	utcDayStartIso,
	VertexGovernanceError,
	vertexBudgetExceededSignal,
	vertexUsageTokens,
	VERTEX_DEPLOYMENT_SCOPE,
	VERTEX_PROVIDER,
} from "@tedix/worker-kit/vertex-governance";

/** Platform credentials handed to the proxy via `ctx.props` (loader-side). */
export interface OutboundProxyProps {
	/** Gemini / Google Generative AI API key (Worker secret `GEMINI_API_KEY`). */
	geminiApiKey?: string | null;
	/** Google service-account JSON used only to mint Vertex OAuth tokens. */
	googleServiceAccountKey?: string | null;
	/** Owning organization, used to namespace imported media in R2. */
	organizationId?: string | null;
	/** Vertex model collection endpoint used by the media bridge. */
	vertexVideoEndpoint?: string | null;
	/** Per-tedi ledger attribution for the governed Vertex budget. */
	tediId?: string | null;
	runId?: string | null;
	workItemId?: string | null;
}

export const VIDEO_ASSET_IMPORT_ORIGIN = "https://video-assets.tedix.internal";

/** The apps/api InternalEntrypoint methods this proxy calls. */
type ApiService = {
	admitSkillMediaProvider(
		input: SkillMediaProviderAdmissionInput,
	): Promise<SkillMediaProviderAdmission>;
	recordSkillMediaKeyUsage(usage: SkillMediaKeyUsage): Promise<void>;
	recordCallCostTelemetry(points: CallCostAnalyticsEvent[]): Promise<void>;
};

/** Read usage from a clone without consuming the caller's response. */
async function responseUsage(upstream: Response) {
	try {
		return (await upstream.clone().json()) as {
			usageMetadata?: unknown;
			candidates?: Array<{
				content?: {
					parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }>;
				};
			}>;
		} | null;
	} catch {
		return null;
	}
}

async function responseUsageTokens(upstream: Response) {
	const response = await responseUsage(upstream);
	return response ? vertexUsageTokens(response.usageMetadata) : undefined;
}

function generatedImageCount(
	response: Awaited<ReturnType<typeof responseUsage>>,
) {
	if (!response) return null;
	if (!Array.isArray(response.candidates)) return 0;
	return response.candidates
		.flatMap((candidate) =>
			Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [],
		)
		.filter(
			(part) =>
				part?.inlineData?.data &&
				typeof part.inlineData.mimeType === "string" &&
				part.inlineData.mimeType.startsWith("image/"),
		).length;
}

export class OutboundProxy extends WorkerEntrypoint<
	SkillRuntimeEnv,
	OutboundProxyProps
> {
	private withStore<T>(fn: () => T | Promise<T>): Promise<T> {
		return import("@tedix/db/core-store/scope").then(({ withCoreStore }) =>
			withCoreStore(this.env, fn, (promise) => this.ctx.waitUntil(promise)),
		);
	}

	async fetch(request: Request): Promise<Response> {
		return this.withStore(() => this.fetchInner(request));
	}

	private async fetchInner(request: Request): Promise<Response> {
		const upgrade = request.headers.get("upgrade")?.toLowerCase();
		if (upgrade === "websocket" || request.headers.has("sec-websocket-key")) {
			throw new Error(
				"WORKFLOW_WEBSOCKET_DISABLED: streaming socket lifetimes cannot be bounded by a durable workflow step",
			);
		}
		try {
			return await this.dispatchRequest(request);
		} catch (error) {
			// Governance refusals are responses, not crashes: tenant workflow code
			// sees a bounded 413/429 it can handle like any provider error.
			if (error instanceof VertexGovernanceError) {
				return Response.json(
					{ error: error.message, signal: error.signal },
					{ status: error.status },
				);
			}
			throw error;
		}
	}

	/** The selected core store; null only for a D1 store with no binding. */
	private async vertexLedgerDb(): Promise<DbQueryClient | null> {
		const env = this.env as CoreStoreEnv;
		const { coreQueryDb, isD1CoreStore } =
			await import("@tedix/db/core-store/scope");
		if (isD1CoreStore(env) && !env.DB) return null;
		return coreQueryDb(env);
	}

	/**
	 * Daily platform Vertex budget gate, read from the `tedi_call_costs`
	 * ledger. A missing DB binding (local dev, unit tests) degrades to no
	 * budget read — the request-size cap and ledger writes still apply.
	 */
	private async assertVertexDailyBudget(surface: string): Promise<void> {
		const db = await this.vertexLedgerDb();
		if (!db) return;
		const totals = await getProviderSpendWindowTotals(db, {
			provider: VERTEX_PROVIDER,
			since: utcDayStartIso(),
		});
		const verdict = evaluateVertexDailyBudget(totals);
		if (!verdict.allowed) {
			const props = this.ctx.props ?? {};
			console.error(
				vertexBudgetExceededSignal(`skill-runtime:${surface}`, verdict, {
					orgId: props.organizationId ?? null,
					tediId: props.tediId ?? null,
					runId: props.runId ?? null,
				}),
			);
		}
		assertVertexBudgetAllowed(verdict);
	}

	/** Write one governed ledger row for a dispatched Vertex call. */
	private recordVertexCall(
		input: Omit<
			VertexCallCostInput,
			"orgId" | "tediId" | "runId" | "workItemId"
		>,
	): void {
		const props = this.ctx.props ?? {};
		const write = (async () => {
			const db = await this.vertexLedgerDb();
			if (!db) return;
			let priced = input.priced ?? null;
			let costReason = input.costReason ?? null;
			const tokens = input.tokens;
			if (
				input.usageKind !== "image_generation" &&
				input.success !== false &&
				typeof tokens?.inputTokens === "number" &&
				typeof tokens?.outputTokens === "number"
			) {
				const resolved = await resolveDirectProviderUsagePrice(
					db,
					{
						provider: VERTEX_PROVIDER,
						modelId: input.model,
						deploymentScope: VERTEX_DEPLOYMENT_SCOPE,
						occurredAt: input.snapshotAt ?? new Date().toISOString(),
					},
					{
						inputTokens: tokens.inputTokens,
						outputTokens: tokens.outputTokens,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
					},
				);
				if (resolved.costUsd !== null && resolved.rateVersionId) {
					priced = {
						costUsd: resolved.costUsd,
						rateVersionId: resolved.rateVersionId,
					};
				}
				costReason = resolved.reason;
			}
			const inserted = await insertCallCosts(db, [
				buildVertexCallCostRow({
					...input,
					orgId: props.organizationId ?? null,
					tediId: props.tediId ?? null,
					runId: props.runId ?? null,
					workItemId: props.workItemId ?? null,
					priced,
					costReason,
				}),
			]);
			if (inserted.length > 0) {
				// This worker holds no Analytics Engine binding, so the matching
				// cost datapoints go through the api's internal entrypoint — same
				// fire-and-forget contract as the ledger write around it.
				await this.api()?.recordCallCostTelemetry(
					inserted.map(callCostAnalyticsEvent),
				);
			}
		})().catch((error) => {
			// Ledger evidence must degrade, never fail the tenant's call.
			console.warn("vertex-direct ledger write failed", error);
		});
		this.ctx.waitUntil?.(write);
	}

	/**
	 * Dispatch one upstream Vertex call under the platform budget, then record
	 * its usage in the per-tedi ledger. `extractUsageTokens` clones the JSON
	 * response for `usageMetadata` without consuming the tenant's stream.
	 */
	private async callVertex(
		request: Request,
		meta: VertexCallMeta,
	): Promise<Response> {
		await this.assertVertexDailyBudget(meta.source);
		const startedAt = Date.now();
		const upstream = await fetchHttpOnly(request);
		const ledger = (async () => {
			const response = meta.extractUsageTokens
				? await responseUsage(upstream)
				: null;
			const url = new URL(request.url);
			const imageGeneration = meta.usageKind === "image_generation";
			const useImageListPrice =
				imageGeneration &&
				meta.model === VERTEX_FLASH_IMAGE_MODEL &&
				url.pathname.includes("/locations/global/");
			const priced =
				upstream.ok && useImageListPrice
					? priceVertexFlashImage(response?.usageMetadata)
					: null;
			this.recordVertexCall({
				source: `vertex-direct:${meta.source}`,
				model: meta.model,
				providerBaseUrl: url.origin,
				success: upstream.ok,
				callDurationMs: Date.now() - startedAt,
				tokens: response
					? vertexUsageTokens(response.usageMetadata)
					: undefined,
				usageKind: meta.usageKind,
				usageUnit: meta.usageUnit,
				usageQuantity: imageGeneration
					? upstream.ok
						? generatedImageCount(response)
						: 0
					: meta.usageQuantity,
				priced,
				costReason:
					imageGeneration && !priced
						? useImageListPrice
							? "invalid_usage"
							: "missing_rate"
						: undefined,
			});
		})().catch((error) => {
			console.warn("vertex-direct ledger read failed", error);
		});
		this.ctx.waitUntil?.(ledger);
		return upstream;
	}

	private api(): ApiService | undefined {
		return this.env.API_SERVICE as unknown as ApiService | undefined;
	}

	/**
	 * Ask apps/api who pays this Google model call. Local runs and unit tests
	 * have no API binding: an unpinned call then runs on Tedix's Vertex.
	 */
	private async admitGoogle(
		model: string,
		pin?: string | null,
	): Promise<GoogleRoute | Response> {
		const organizationId = this.ctx.props?.organizationId;
		const api = this.api();
		if (!api || !organizationId)
			return pin
				? Response.json(
						{ error: "Provider admission is unavailable" },
						{ status: 503 },
					)
				: { payer: "tedix" };
		let decision: SkillMediaProviderAdmission;
		try {
			decision = await api.admitSkillMediaProvider({
				organizationId,
				model,
				pin: pin ?? null,
			});
		} catch (error) {
			console.warn("skill media provider admission failed", error);
			return Response.json(
				{ error: "Provider admission is unavailable; try again" },
				{ status: 503 },
			);
		}
		if (!decision.allowed)
			return Response.json(
				{ error: decision.message, code: decision.code },
				{ status: 403 },
			);
		return decision.payer === "tenant"
			? {
					payer: "tenant",
					providerKeyId: decision.providerKeyId,
					apiKey: decision.apiKey,
				}
			: { payer: "tedix" };
	}

	/**
	 * Send a call the organization's own Google key pays. It is outside the
	 * platform Vertex budget; its ledger row goes to apps/api, which prices it
	 * and counts it against that key's spend limit.
	 */
	private async callOwnKey(
		route: TenantGoogleRoute,
		request: Request,
		meta: VertexCallMeta,
	): Promise<Response> {
		const startedAt = Date.now();
		const upstream = await fetchHttpOnly(request);
		if (meta.operationRead) return upstream;
		const props = this.ctx.props ?? {};
		const ledger = (async () => {
			const tokens = meta.extractUsageTokens
				? await responseUsageTokens(upstream)
				: undefined;
			await this.api()?.recordSkillMediaKeyUsage({
				organizationId: props.organizationId ?? "",
				providerKeyId: route.providerKeyId,
				model: meta.model,
				tediId: props.tediId ?? null,
				runId: props.runId ?? null,
				workItemId: props.workItemId ?? null,
				success: upstream.ok,
				callDurationMs: Date.now() - startedAt,
				tokens: tokens && {
					inputTokens: tokens.inputTokens,
					outputTokens: tokens.outputTokens,
				},
				usageKind: meta.usageKind ?? null,
				usageUnit: meta.usageUnit ?? null,
				usageQuantity: meta.usageQuantity ?? null,
			});
		})().catch((error) => {
			// Ledger evidence must degrade, never fail the tenant's call.
			console.warn("own-key skill ledger write failed", error);
		});
		this.ctx.waitUntil?.(ledger);
		return upstream;
	}

	private async dispatchRequest(request: Request): Promise<Response> {
		const props = this.ctx.props ?? {};
		const provider: OutboundProviderHost = {
			props,
			env: this.env,
			callVertex: (request, meta) => this.callVertex(request, meta),
			assertVertexDailyBudget: (surface) =>
				this.assertVertexDailyBudget(surface),
			admitGoogle: (model, pin) => this.admitGoogle(model, pin),
			callOwnKey: (route, request, meta) =>
				this.callOwnKey(route, request, meta),
		};
		let url: URL;
		try {
			url = new URL(request.url);
		} catch {
			// Unparseable target — forward untouched and let fetch surface it.
			return fetchHttpOnly(request);
		}

		if (
			request.method === "POST" &&
			url.origin === VIDEO_ASSET_IMPORT_ORIGIN &&
			url.pathname === WORKSPACE_IMAGE_PATH
		) {
			return generateWorkspaceImage(provider, request);
		}

		if (
			request.method === "POST" &&
			url.origin === VIDEO_ASSET_IMPORT_ORIGIN &&
			url.pathname === "/verify-product-keyframe-gate"
		) {
			return verifyProductKeyframeGate(provider, request);
		}

		if (
			request.method === "POST" &&
			url.origin === VIDEO_ASSET_IMPORT_ORIGIN &&
			url.pathname === "/submit-vertex-veo-background"
		) {
			return submitVertexVeoBackground(provider, request);
		}

		if (
			request.method === "POST" &&
			url.origin === VIDEO_ASSET_IMPORT_ORIGIN &&
			url.pathname === "/generate-and-judge-product-keyframes"
		) {
			return generateAndJudgeProductKeyframes(provider, request);
		}

		if (
			request.method === "POST" &&
			url.origin === VIDEO_ASSET_IMPORT_ORIGIN &&
			url.pathname === "/submit-vertex-veo-reference-assets"
		) {
			return submitVertexVeoReferenceAssets(provider, request);
		}

		if (
			request.method === "POST" &&
			url.origin === VIDEO_ASSET_IMPORT_ORIGIN &&
			(url.pathname === "/submit-vertex-veo-keyframes" ||
				url.pathname === "/submit-vertex-veo-keyframe")
		) {
			return submitVertexVeoKeyframes(provider, request, url);
		}

		if (
			request.method === "POST" &&
			url.origin === VIDEO_ASSET_IMPORT_ORIGIN &&
			url.pathname === "/judge-video-render"
		) {
			return judgeVideoRender(provider, request);
		}

		if (
			request.method === "POST" &&
			url.origin === VIDEO_ASSET_IMPORT_ORIGIN &&
			(url.pathname === "/import-vertex-veo" ||
				url.pathname === "/poll-vertex-veo")
		) {
			return importOrPollVertexVeo(provider, request, url);
		}

		const host = url.hostname.toLowerCase();

		// Google Gemini, via either backend:
		//  - Vertex AI (`aiplatform.googleapis.com`, incl. regional
		//    `{region}-aiplatform.googleapis.com`) — bills to the GCP project's
		//    Cloud billing account. Tedix-paid calls run here.
		//  - Gemini API (`generativelanguage.googleapis.com`) — where an
		//    organization's own Google key from Providers runs its calls.
		const isVertex = isVertexHost(host);
		const isAiStudio = hostMatches(host, "generativelanguage.googleapis.com");
		if (isVertex || isAiStudio) {
			return handleGoogleRequest(provider, request, url, isVertex);
		}

		// Not an allow-listed provider host — forward unmodified. The skill
		// opted into network access; we just never attach a platform secret.
		return fetchHttpOnly(request);
	}
}
