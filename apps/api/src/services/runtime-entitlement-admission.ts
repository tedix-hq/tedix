import { EmbeddedUsageAttributionSchema } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb, scopedCoreQueryDb } from "@tedix/db/core-store/scope";
import {
	captureCloudflareAutoRouting,
	type BedrockEnv,
} from "@tedix/workers-ai/gateway-transport";
import type {
	AuthorizeRuntimeInferenceInput,
	AuthorizeRuntimeInferenceResponse,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	freezeProviderExecutionIdentity,
	MAX_PROVIDER_EXECUTION_SEND_WINDOW_MS,
	providerDeploymentScope,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	localModelConfig,
	type LocalModelEnv,
} from "@tedix/api-contract/schemas/local-model";
import { FiniteExecutionAuthorizationSchema } from "@tedix/api-contract/schemas/billing-historical-exposure";
import { verifyRuntimeInferenceOrigin } from "@tedix/auth/runtime-inference-origin";
import { getFiniteExecutionAuthorization } from "@tedix/db/queries/billing/historical-exposure";
import { latestHistoricalDecision } from "@tedix/db/queries/billing/historical-exposure-reads";
import type { DbClient } from "@tedix/db/client";
import {
	assertProviderExecutionMatches,
	buildProviderExecutionInsertStatement,
	findProviderExecutionAdmission,
	prepareProviderExecutionAdmission,
	prepareKernelAutoRoutingAdmission,
} from "@tedix/db/queries/provider-executions";
import { startInferenceReads } from "@tedix/db/queries/billing/inference-reads";
import type { NewProviderExecutionAttemptRow } from "@tedix/db/schema/provider-executions";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import {
	authorizeDataResidency,
	authorizeRouteResidency,
	DataResidencyError,
} from "./data-residency";
import { RuntimeEntitlementDenialCodeSchema } from "@tedix/api-contract/schemas/runtime-entitlements";
import { recordResidencyExecution } from "@tedix/db/queries/data-residency";
import { authorizeRuntimeBudget } from "./runtime-budget-admission";
import { recordOwnKeyFallback } from "./own-key-fallback-event";
import { resolveProviderModelRate } from "./provider-model-pricing";
import {
	resolveRuntimeInferenceProvider,
	type InferenceProviderSource,
} from "./runtime-inference-provider-source";
import {
	readProviderExecutionReplay,
	readReplay,
} from "./runtime-inference-replay";
import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";

export async function authorizeRuntimeInference(
	input: {
		db: DbClient;
		env:
			| (CloudflareEnv & CoreStoreEnv & LocalModelEnv)
			| ({
					TEDIX_BILLING_SETTLEMENT_MODE?: string;
					SECRETS_MASTER_KEY?: string;
			  } & BedrockEnv &
					LocalModelEnv &
					CoreStoreEnv);
	} & (
		| { plane: "remote_runtime"; request: AuthorizeRuntimeInferenceInput }
		| {
				// Trusted server planes: the in-API kernel and the workspace object,
				// which reaches apps/api only over its service binding.
				plane: "organization_kernel" | "workspace_object";
				request: Omit<AuthorizeRuntimeInferenceInput, "originToken">;
				/** Set only by a server-owned background model selector, never by RPC input. */
				providerSource?: InferenceProviderSource;
		  }
	) & {
			nowMs?: number;
		},
): Promise<AuthorizeRuntimeInferenceResponse> {
	let phase = "validate_caller";
	const startedAt = performance.now();
	let phaseAt = startedAt;
	const phases: Record<string, number> = {};
	const enterPhase = (next: string) => {
		const now = performance.now();
		phases[phase] = (phases[phase] ?? 0) + now - phaseAt;
		phaseAt = now;
		phase = next;
	};
	const context: {
		plane?: "remote_runtime" | "organization_kernel" | "workspace_object";
		settlementMode?: "managed" | "external" | "disabled";
		originKind?: "accepted_native" | "unselected_native";
		rootClass?: "AgentTediDO";
		selectedClass?: string;
		rootGeneration?: number;
		selectedGeneration?: number;
		hasFiniteAuthorization?: boolean;
		executionId?: string;
	} = {};
	try {
		if (
			input.plane !== "remote_runtime" &&
			input.plane !== "organization_kernel" &&
			input.plane !== "workspace_object"
		)
			throw new Error("Inference requires a server-owned caller plane");
		context.plane = input.plane;
		enterPhase("validate_execution");
		input = {
			...input,
			request: structuredClone(input.request),
		} as typeof input;
		let identity = freezeProviderExecutionIdentity(input.request.execution);
		if (identity.requestModel === "cloudflare/auto") {
			if (!identity.autoRouting)
				throw Error("Auto inference requires routing evidence");
			const messages =
				identity.autoRouting.modality === "image"
					? [{ content: [{ type: "image_url" }] }]
					: [];
			const configured = captureCloudflareAutoRouting(input.env, messages);
			if (JSON.stringify(identity.autoRouting) !== JSON.stringify(configured))
				throw Error("Deployment Auto routing mismatch");
		}
		enterPhase("resolve_settlement_mode");
		const mode = resolveBillingSettlementMode(input.env);
		if (identity.provider === "local-openai") {
			const local = localModelConfig(input.env);
			if (
				input.plane === "remote_runtime" ||
				mode !== "disabled" ||
				!local?.ids.includes(identity.requestModel) ||
				new URL(local.baseUrl).origin !== identity.providerOrigin
			)
				throw new Error(
					"Local inference requires the configured loopback model and a trusted local caller",
				);
		}
		context.settlementMode = mode;
		if (mode !== input.request.settlementMode)
			throw new Error("Runtime settlement mode mismatch");
		const now = input.nowMs ?? Date.now();
		enterPhase("verify_origin");
		const origin =
			input.plane === "remote_runtime"
				? await verifyRuntimeInferenceOrigin({
						secret: input.env.SECRETS_MASTER_KEY ?? "",
						token: input.request.originToken,
						request: (({ originToken: _token, ...projection }) => projection)(
							input.request,
						),
						nowMs: now,
					})
				: null;
		if (origin) {
			context.originKind = origin.kind;
			context.rootClass = origin.root.className;
			context.selectedClass = origin.selected.className;
			context.rootGeneration = origin.root.generation;
			context.selectedGeneration = origin.selected.generation;
		}
		enterPhase("residency_and_replay_reads");
		// Prefer the request's own core client over one the caller captured.
		const residencyDb = scopedCoreQueryDb() ? coreDb(input.env) : input.db;
		// Residency and grant failures take precedence over a parallel replay-read failure.
		const reads = startInferenceReads(residencyDb, {
			organizationId: input.request.organizationId,
			tediId: input.request.tediId,
			idempotencyKey: input.request.idempotencyKey,
			billingPlan: mode === "managed",
		});
		const existingRead = readReplay(
			() =>
				findProviderExecutionAdmission(
					input.db,
					input.request.organizationId,
					input.request.idempotencyKey,
				),
			reads.execution,
		).then(
			(value) => ({ ok: true, value }) as const,
			(error: unknown) => ({ ok: false, error }) as const,
		);
		const provider = await resolveRuntimeInferenceProvider(
			{ ...input, residencyDb, now, reads, enterPhase },
			identity,
		);
		if (!provider.allowed) return provider;
		const { ownKey, modality, directVendorKey, resolvePlatformBedrock } =
			provider;
		identity = provider.identity;
		let residency = provider.residency;
		// The organization's own key or gateway pays upstream: no credits move.
		const tenantPaid = ownKey !== null;
		// Its key, gateway or model route sends to the endpoint, account and
		// region it names, so residency is checked on that final route. A
		// fallback hop is admitted as its own call and checked the same way.
		const finalRoute = identity;
		const readRouteResidency = () =>
			tenantPaid
				? authorizeRouteResidency({
						db: residencyDb,
						organizationId: input.request.organizationId,
						execution: finalRoute,
						now: input.nowMs ?? Date.now(),
						modalities: [modality],
					})
				: Promise.resolve(null);
		enterPhase("route_residency");
		const routeResidency = await readRouteResidency();
		// AI Gateway prices Azure from Cloudflare's public list; senders override it
		// with this governed rate. The estimated input picks the context band.
		const rateRead =
			identity.provider === "azure-openai"
				? resolveProviderModelRate(input.env, {
						provider: identity.provider,
						modelId: identity.requestModel,
						deploymentScope: providerDeploymentScope(identity),
						occurredAt: new Date(now).toISOString(),
						inputTokens: input.request.estimatedInputTokens,
					})
				: null;
		if (ownKey?.requiresRate && (await rateRead)?.status !== "resolved")
			return {
				allowed: false,
				code: "provider_key_unavailable",
				message:
					"This Azure deployment needs a pricing rate to enforce the key's monthly spend limit.",
				entitlement: null,
			};
		enterPhase("read_latest_decision");
		const current = origin
			? await latestHistoricalDecision(
					input.db,
					origin.root.owner.orgId,
					origin.root.owner.tediId,
				)
			: null;
		enterPhase("read_authorization");
		const verified = current
			? await getFiniteExecutionAuthorization(
					input.db,
					origin!.root.owner.orgId,
					origin!.root.owner.tediId,
					current.id,
				)
			: null;
		enterPhase("prepare_candidate");
		const parsed = FiniteExecutionAuthorizationSchema.safeParse(
			verified?.payload,
		);
		const authorization = parsed.success ? parsed.data : null;
		context.hasFiniteAuthorization = authorization !== null;
		const sendBefore = authorization
			? Math.min(
					now + MAX_PROVIDER_EXECUTION_SEND_WINDOW_MS,
					now + authorization.input.maxSendDurationSeconds * 1000,
					Date.parse(authorization.input.expiresAt),
					Date.parse(authorization.input.funding.periodEnd),
				)
			: now + MAX_PROVIDER_EXECUTION_SEND_WINDOW_MS;
		const candidate: NewProviderExecutionAttemptRow = {
			...identity,
			id: crypto.randomUUID(),
			organizationId: input.request.organizationId,
			userId: input.request.userId ?? null,
			tediId: input.request.tediId ?? null,
			source: input.request.source,
			runId: input.request.runId ?? null,
			workItemId: input.request.workItemId,
			traceId: input.request.traceId ?? null,
			embeddedAttribution: origin
				? (EmbeddedUsageAttributionSchema.safeParse(
						input.request.metadata?.embeddedAttribution,
					).data ?? null)
				: null,
			idempotencyKey: input.request.idempotencyKey,
			settlementMode: tenantPaid ? "external" : mode,
			billingReservationId:
				mode === "managed" && !tenantPaid ? crypto.randomUUID() : null,
			deploymentScope: providerDeploymentScope(identity),
			authorizedAt: new Date(now).toISOString(),
			sendBefore: new Date(sendBefore).toISOString(),
			providerKeyId: ownKey?.providerKeyId ?? null,
		};
		enterPhase("replay_read_result");
		const existingResult = await existingRead;
		if (!existingResult.ok) throw existingResult.error;
		const existing = existingResult.value;
		if (existing) {
			enterPhase("validate_original_window");
			// Original persisted IDs and window are the only retry authority; never renew them.
			Object.assign(candidate, {
				id: existing.id,
				billingReservationId: existing.billingReservationId,
				authorizedAt: existing.authorizedAt,
				sendBefore: existing.sendBefore,
			});
			if (Date.parse(existing.sendBefore) <= now)
				throw new Error("Execution admission expired");
		}
		enterPhase("prepare_native_guard");
		const prepared = origin
			? await prepareProviderExecutionAdmission(
					input.db,
					candidate,
					origin,
					authorization,
				)
			: identity.requestModel === "cloudflare/auto"
				? await prepareKernelAutoRoutingAdmission(candidate)
				: null;
		const execution = prepared?.execution ?? candidate;
		if (existing) {
			enterPhase("validate_replay_identity");
			assertProviderExecutionMatches(existing, execution);
			enterPhase("replay_guard_read");
			if (
				prepared &&
				!(await readProviderExecutionReplay(
					input.db,
					candidate.organizationId,
					candidate.idempotencyKey,
					prepared.guard,
				))
			)
				throw new Error("Native execution policy no longer permits replay");
		}
		const {
			execution: _identity,
			workItemId: _workItem,
			originToken: _originToken,
			metadata,
			...budget
		} = input.request as Omit<AuthorizeRuntimeInferenceInput, "originToken"> & {
			originToken?: string;
		};
		const {
			embeddedAttribution: _embedded,
			capsOutputTokens,
			...budgetMetadata
		} = metadata ?? {};
		enterPhase("budget_admission");
		const decision = await authorizeRuntimeBudget({
			...input,
			tenantPaid,
			// Workspace chat always lowers its limit; a tedi runtime call says so.
			capsOutput:
				input.plane === "workspace_object" || capsOutputTokens === true,
			request: {
				...budget,
				metadata: metadata ? budgetMetadata : undefined,
				provider: identity.provider,
				model: identity.requestModel,
			},
			execution: mode === "managed" ? execution : undefined,
			executionGuard: prepared?.guard,
			executionPersisted: Boolean(existing),
			reads,
			workItemId: input.request.workItemId ?? null,
		});
		if (!decision.allowed) return decision;
		if (!existing && mode !== "managed") {
			enterPhase("unmanaged_insert");
			await buildProviderExecutionInsertStatement(
				input.db,
				execution,
				prepared?.guard,
			);
		}
		enterPhase("final_execution_and_residency_reads");
		const residencyRead = (
			identity.provider === "tenant" ||
			directVendorKey ||
			(identity.provider === "azure-openai" && tenantPaid)
				? Promise.resolve(null)
				: authorizeDataResidency({
						db: residencyDb,
						organizationId: candidate.organizationId,
						execution: identity,
						masterKey: input.env.SECRETS_MASTER_KEY,
						now: input.nowMs ?? Date.now(),
						modality,
					})
		).then(
			(value) => ({ ok: true, value }) as const,
			(error: unknown) => ({ ok: false, error }) as const,
		);
		const routeResidencyRead = readRouteResidency().then(
			(value) => ({ ok: true, value }) as const,
			(error: unknown) => ({ ok: false, error }) as const,
		);
		const persisted = await findProviderExecutionAdmission(
			input.db,
			candidate.organizationId,
			candidate.idempotencyKey,
			prepared?.guard,
		);
		if (!persisted) throw new Error("Execution admission was not persisted");
		enterPhase("validate_persisted_identity");
		assertProviderExecutionMatches(persisted, execution);
		context.executionId = persisted.id;
		const residencyResult = await residencyRead;
		if (!residencyResult.ok) throw residencyResult.error;
		const currentResidency = residencyResult.value;
		if (
			Boolean(currentResidency) !== Boolean(residency) ||
			(residency &&
				currentResidency &&
				(currentResidency.policy.revision !== residency.policy.revision ||
					currentResidency.member.memberKey !== residency.member.memberKey ||
					currentResidency.member.revision !== residency.member.revision ||
					Object.entries(identity).some(
						([key, value]) =>
							JSON.stringify(
								currentResidency.member.execution[key as keyof typeof identity],
							) !== JSON.stringify(value),
					)))
		)
			throw new DataResidencyError(
				"RESIDENCY_POLICY_UNAVAILABLE",
				"Data residency changed while this request was queued. Retry the turn with the current setting.",
			);
		residency = currentResidency;
		const routeResult = await routeResidencyRead;
		if (!routeResult.ok) throw routeResult.error;
		const currentRoute = routeResult.value;
		if (
			Boolean(currentRoute) !== Boolean(routeResidency) ||
			(routeResidency &&
				currentRoute &&
				(currentRoute.policy.revision !== routeResidency.policy.revision ||
					currentRoute.member.memberKey !== routeResidency.member.memberKey ||
					currentRoute.member.revision !== routeResidency.member.revision))
		)
			throw new DataResidencyError(
				"RESIDENCY_POLICY_UNAVAILABLE",
				"Data residency changed while this request was queued. Retry the turn with the current setting.",
			);
		const rate = await rateRead;
		const residencyEvidence = residency ?? currentRoute;
		if (residencyEvidence) {
			await recordResidencyExecution(input.db, {
				executionId: persisted.id,
				organizationId: candidate.organizationId,
				policyRevision: residencyEvidence.policy.revision,
				memberKey: residencyEvidence.member.memberKey,
				poolRevision: residencyEvidence.member.revision,
				providerOrigin: identity.providerOrigin!,
				evidenceRef: residencyEvidence.member.evidenceRef,
				credentialRef: residencyEvidence.member.credentialRef,
				createdAt: new Date(now).toISOString(),
			});
		}
		const { ownKeyFallback } = provider;
		// The workspace object tells its own chat from the response.
		if (ownKeyFallback && !existing && input.plane !== "workspace_object")
			await recordOwnKeyFallback(input.db, {
				plane: input.plane,
				request: input.request,
				ownKeyFallback,
			});
		return {
			...(ownKeyFallback ? { ownKeyFallback } : {}),
			...(resolvePlatformBedrock ? { providerExecution: identity } : {}),
			...(residency
				? { providerApiKey: residency.apiKey, providerExecution: identity }
				: {}),
			...(ownKey
				? {
						...("awsCredentials" in ownKey
							? { providerAwsCredentials: ownKey.awsCredentials }
							: {
									providerApiKey: ownKey.apiKey,
									...(ownKey.extraHeaders
										? { providerHeaders: ownKey.extraHeaders }
										: {}),
								}),
						providerExecution: identity,
						tenantPaid: true as const,
						providerKeyId: ownKey.providerKeyId,
					}
				: {}),
			...(rate?.status === "resolved"
				? {
						providerRate: {
							rateVersionId: rate.rate.id,
							inputMicrousdPerMillion: rate.rate.inputMicrousdPerMillion,
							outputMicrousdPerMillion: rate.rate.outputMicrousdPerMillion,
							cacheReadMicrousdPerMillion:
								rate.rate.cacheReadMicrousdPerMillion,
							cacheWriteMicrousdPerMillion:
								rate.rate.cacheWriteMicrousdPerMillion,
						},
					}
				: {}),
			...decision,
			attributionVersion: 3,
			executionId: persisted.id,
			sendBefore: residencyEvidence
				? new Date(
						Math.min(
							Date.parse(persisted.sendBefore),
							Date.parse(residencyEvidence.member.expiresAt),
							(input.nowMs ?? Date.now()) + 10_000,
						),
					).toISOString()
				: persisted.sendBefore,
		};
	} catch (error) {
		if (error instanceof DataResidencyError)
			return {
				allowed: false,
				code: RuntimeEntitlementDenialCodeSchema.parse(
					error.code.toLowerCase(),
				),
				message: error.message,
				entitlement: null,
			};
		// Diagnostics must never replace the original financial/admission failure.
		try {
			console.error("[runtime-inference-admission] Failed", {
				phase,
				...context,
				topology: safeExceptionTopology(error),
				...safeErrorClassification(error),
			});
		} catch {
			// Classification and console implementations can themselves throw.
		}
		throw error;
	} finally {
		enterPhase("done");
		try {
			console.log(
				JSON.stringify({
					_tr: "inference_admission_phases",
					runId: input.request.runId ?? null,
					executionId: context.executionId ?? null,
					plane: input.plane,
					phases,
					totalMs: performance.now() - startedAt,
				}),
			);
		} catch {
			// Telemetry must not change admission.
		}
	}
}
