import { EmbeddedUsageAttributionSchema } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { parseModelRef } from "@tedix/api-contract/schemas/model-catalog";
import {
	effectiveProviders,
	gatewayForModelRef,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-providers";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import {
	captureCloudflareAutoRouting,
	type AiGatewayTransportEnv,
} from "@tedix/workers-ai/gateway-transport";
import type {
	AuthorizeRuntimeInferenceInput,
	AuthorizeRuntimeInferenceResponse,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	freezeProviderExecutionIdentity,
	gatewayProviderOfRef,
	providerDeploymentScope,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	localModelConfig,
	type LocalModelEnv,
} from "@tedix/api-contract/schemas/local-model";
import { FiniteExecutionAuthorizationSchema } from "@tedix/api-contract/schemas/billing";
import { verifyRuntimeInferenceOrigin } from "@tedix/auth/runtime-inference-origin";
import {
	getFiniteExecutionAuthorization,
	latestHistoricalDecision,
} from "@tedix/db/queries/billing/historical-exposure";
import type { DbClient } from "@tedix/db/client";
import {
	assertProviderExecutionMatches,
	buildProviderExecutionInsertStatement,
	findProviderExecutionAdmission,
	prepareProviderExecutionAdmission,
	prepareKernelAutoRoutingAdmission,
} from "@tedix/db/queries/provider-executions";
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
import { resolveProviderModelRate } from "./provider-model-pricing";
import { resolveCapability } from "@tedix/db/queries/control-plane/capability";
import {
	MODEL_ROUTE_DEFINITION_KEY,
	parseModelRoutePolicy,
	tenantModelRouteHops,
} from "@tedix/api-contract/schemas/model-route";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import {
	admitGatewayProvider,
	admitProviderKey,
	recordProviderTransitions,
} from "./provider-key-admission";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";

export type InferenceProviderSource = {
	id: string;
	modelRef: string;
	kind: "tedix_included" | "api_key" | "gateway";
	afterTenant: boolean;
	gatewayBaseUrl?: string;
};

export async function authorizeRuntimeInference(
	input: {
		db: DbClient;
		env:
			| (CloudflareEnv & CoreStoreEnv & LocalModelEnv)
			| ({
					TEDIX_BILLING_SETTLEMENT_MODE?: string;
					SECRETS_MASTER_KEY?: string;
			  } & AiGatewayTransportEnv &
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
		// Read the selected store without a caller-supplied D1 bookmark.
		const residencyDb =
			input.env.CORE_STORE || "DB" in input.env ? coreDb(input.env) : input.db;
		// Residency and grant failures take precedence over a parallel replay-read failure.
		const existingRead = findProviderExecutionAdmission(
			input.db,
			input.request.organizationId,
			input.request.idempotencyKey,
		).then(
			(value) => ({ ok: true, value }) as const,
			(error: unknown) => ({ ok: false, error }) as const,
		);
		// Organization model-route hop: the caller claims the org's own key and
		// declared origin. Verify against the org's PINNED capability revision —
		// the run's revision, not the current head — so an override landing
		// mid-run cannot change what an admitted call does, and a foreign org's
		// pin resolves to nothing here.
		let tenantRouteRevisionId: string | null = null;
		let tenantApiKey: string | null = null;
		// A call to the organization's own gateway (Settings > Providers) is
		// admitted against its providers, not a model-route revision.
		const gatewayCall =
			identity.provider === "tenant" &&
			gatewayProviderOfRef(identity.requestModel) !== null;
		let pinnedKey: string | null = null;
		let tedixSource = false;
		if (input.plane !== "remote_runtime" && input.providerSource) {
			const { id, modelRef, kind, afterTenant, gatewayBaseUrl } =
				input.providerSource;
			const model = parseModelRef(modelRef);
			const policy = await getOrganizationRunnerPolicy(
				residencyDb,
				input.request.organizationId,
			);
			const providers = effectiveProviders(policy);
			const source = providers[id];
			const gatewayModel = gatewayCall && gatewayProviderOfRef(modelRef) === id;
			const slug = gatewayModel ? identity.deployment : model?.modelId;
			tedixSource = source?.kind === "tedix_included";
			if (
				!model ||
				!slug ||
				!source?.enabled ||
				source.kind !== kind ||
				source.models[slug]?.hidden ||
				(gatewayModel
					? source.kind !== "gateway" ||
						identity.requestModel !== modelRef ||
						gatewayForModelRef(providers, modelRef)?.baseUrl !== gatewayBaseUrl
					: !source.chatProviders?.includes(model.provider) ||
						slug !== identity.requestModel ||
						identity.provider !==
							(model.provider === "google"
								? "google-ai-studio"
								: model.provider)) ||
				(tedixSource &&
					(tedixCreditsOff(policy) ||
						(afterTenant && !tedixFallbackAllowed(policy))))
			)
				return {
					allowed: false,
					code: "model_route_unavailable",
					entitlement: null,
				};
			if (source.kind === "api_key") pinnedKey = id;
		}
		if (identity.provider === "tenant" && !gatewayCall) {
			const pinned =
				typeof input.request.metadata?.modelRouteRevisionId === "string"
					? input.request.metadata.modelRouteRevisionId
					: null;
			const resolved = await resolveCapability(
				residencyDb,
				input.request.organizationId,
				"model-route",
				pinned,
			);
			const policy = parseModelRoutePolicy(
				resolved?.definition?.[MODEL_ROUTE_DEFINITION_KEY],
			);
			const hop =
				policy && resolved?.owner === "organization"
					? tenantModelRouteHops(policy, identity.requestModel).find(
							(candidate) => {
								try {
									return (
										new URL(candidate.route.baseUrl).origin ===
											identity.providerOrigin &&
										candidate.upstreamModelId === identity.deployment
									);
								} catch {
									return false;
								}
							},
						)
					: null;
			if (!hop || !input.env.SECRETS_MASTER_KEY) {
				return {
					allowed: false,
					code: "model_route_unavailable",
					message:
						"The organization's model route does not map this request on the pinned revision.",
					entitlement: null,
				};
			}
			const secret = await getOrgSecret(
				residencyDb,
				input.request.organizationId,
				hop.route.auth.credentialRef,
			);
			// Secret rotation keeps calls working; revocation stops them here.
			if (!secret) {
				return {
					allowed: false,
					code: "model_route_unavailable",
					message:
						"The credential reference on the organization's model route does not resolve.",
					entitlement: null,
				};
			}
			tenantApiKey = await decryptSecret(
				input.env.SECRETS_MASTER_KEY,
				input.request.organizationId,
				secret.encryptedValue,
			);
			tenantRouteRevisionId = resolved!.revisionId;
		}
		const modality =
			input.request.metadata?.residencyModality === "image"
				? "image"
				: input.request.metadata?.residencyModality === "text"
					? "text"
					: "unknown";
		let residency =
			identity.provider === "tenant" || pinnedKey
				? null
				: await authorizeDataResidency({
						db: residencyDb,
						organizationId: input.request.organizationId,
						execution: identity,
						masterKey: input.env.SECRETS_MASTER_KEY,
						now,
						modality,
					});
		if (residency)
			identity = freezeProviderExecutionIdentity(residency.member.execution);
		enterPhase("provider_key");
		// Cloudflare AI Search embeds inside Tedix's own account and cannot use
		// an organization's key, so such a call is admitted on Tedix's account
		// (credits-off and caps still apply). Only the in-API kernel may ask.
		const tedixAccountOnly =
			input.plane === "organization_kernel" &&
			input.request.metadata?.tedixAccountOnly === true;
		const providerKey =
			residency || tedixSource || tedixAccountOnly
				? null
				: await (gatewayCall ? admitGatewayProvider : admitProviderKey)({
						db: residencyDb,
						masterKey: input.env.SECRETS_MASTER_KEY,
						organizationId: input.request.organizationId,
						identity,
						now,
						expectedBaseUrl:
							input.plane !== "remote_runtime"
								? input.providerSource?.gatewayBaseUrl
								: undefined,
						// A call pinned to one own key (its provider id) stays on it.
						pin:
							pinnedKey ??
							(typeof input.request.metadata?.providerKeyId === "string"
								? input.request.metadata.providerKeyId
								: null),
					});
		if (providerKey?.transitions?.length)
			await recordProviderTransitions(input.db, {
				organizationId: input.request.organizationId,
				idempotencyKey: input.request.idempotencyKey,
				model: identity.requestModel,
				transitions: providerKey.transitions,
			});
		if (providerKey?.kind === "denied") return providerKey.response;
		const ownKey = providerKey?.kind === "key" ? providerKey : null;
		if (pinnedKey && !ownKey)
			return {
				allowed: false,
				code: "provider_key_unavailable",
				entitlement: null,
			};
		if (ownKey) identity = freezeProviderExecutionIdentity(ownKey.identity);
		// The organization's own key or model route pays upstream: no credits move.
		const tenantPaid = tenantRouteRevisionId !== null || ownKey !== null;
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
					now + 600_000,
					now + authorization.input.maxSendDurationSeconds * 1000,
					Date.parse(authorization.input.expiresAt),
					Date.parse(authorization.input.funding.periodEnd),
				)
			: now + 600_000;
		const candidate: NewProviderExecutionAttemptRow = {
			...identity,
			id: crypto.randomUUID(),
			organizationId: input.request.organizationId,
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
			// The organization model-route revision this call runs on.
			modelRouteRevisionId: tenantRouteRevisionId,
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
				!(await findProviderExecutionAdmission(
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
		const { embeddedAttribution: _embedded, ...budgetMetadata } =
			metadata ?? {};
		enterPhase("budget_admission");
		const decision = await authorizeRuntimeBudget({
			...input,
			tenantPaid,
			request: {
				...budget,
				metadata: metadata ? budgetMetadata : undefined,
				provider: identity.provider,
				model: identity.requestModel,
			},
			execution: mode === "managed" && !tenantPaid ? execution : undefined,
			executionGuard: prepared?.guard,
			executionPersisted: Boolean(existing),
			workItemId: input.request.workItemId ?? null,
		});
		if (!decision.allowed) return decision;
		if (!existing && (mode !== "managed" || tenantPaid)) {
			enterPhase("unmanaged_insert");
			await buildProviderExecutionInsertStatement(
				input.db,
				execution,
				prepared?.guard,
			);
		}
		enterPhase("final_execution_and_residency_reads");
		const residencyRead = (
			identity.provider === "tenant"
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
		return {
			...(residency
				? { providerApiKey: residency.apiKey, providerExecution: identity }
				: {}),
			...(tenantRouteRevisionId && tenantApiKey
				? {
						providerApiKey: tenantApiKey,
						providerExecution: identity,
						tenantPaid: true as const,
						modelRouteRevisionId: tenantRouteRevisionId,
					}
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
