/**
 * The kernel's `WorkersAiClient` — the two app-owned seams of
 * `@tedix/workers-ai` bound to this Worker's own policy.
 *
 * The shared transport owns gateway-vs-binding, wire shapes, and tool-call
 * recovery, and branches on nothing app-specific. What it does NOT own, and
 * deliberately requires the caller to supply, is:
 *
 *   - AUTHORIZATION — `reserveKernelBilling`: every paid kernel inference is
 *     admitted and metered against the org's entitlement BEFORE it leaves the
 *     Worker. It throws the canonical `Inference blocked by billing policy:
 *     <code>` marker on a deterministic denial (classified by
 *     `billingPolicyDenialCode`, rethrown by the callers rather than folded
 *     into a provider-outage result).
 *   - ATTRIBUTION — `kernelGatewayMetadata`: the kernel's AI Gateway encoder,
 *     covered by `gateway-attribution.test.ts`. It is
 *     applied to the context RETURNED by the reservation, so the minted
 *     reservation id rides along in the `cf-aig-metadata` tag.
 *
 * `kernelGatewayMetadata` always emits a populated record, so every kernel
 * Workers AI call is tagged on both the gateway and the binding path — the
 * behaviour the two deleted app-local transport copies had.
 */

import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { BillingUsageSource } from "@tedix/db/schema/billing-usage";
import type { WorkersAiClient } from "@tedix/workers-ai/key-authorization";
import type { WorkersAiTransportEnv } from "@tedix/workers-ai/transport-types";
import {
	applyKernelProviderCredential,
	kernelRegionalExecution,
} from "./billing-execution";
import { reserveKernelBilling } from "./billing-reservation";
import { recordProviderKeyUsage } from "../../../services/provider-key-usage";
import {
	observeApiResponse,
	reportApiCall,
} from "../../../services/ended-call-report";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	type KernelGatewayContext,
	kernelGatewayMetadata,
} from "./gateway-attribution";

/** Env the kernel's Workers AI client reads: the transport's, plus billing. */
export interface KernelWorkersAiEnv
	extends WorkersAiTransportEnv, CoreStoreEnv {
	/** Analytics Engine sink for call-cost mirror datapoints. */
	D1_REQUESTS?: AnalyticsEngineDataset;
	TEDIX_BILLING_SETTLEMENT_MODE?: string;
}

/**
 * Bind one kernel Workers AI client: correlation context in, an authorizer that
 * reserves billing and returns the kernel attribution out.
 *
 * `context` is the immutable per-turn correlation (org, run, work item, session
 * key, source); `billingSource` overrides the financial usage category for
 * non-kernel surfaces that ride the same transport (e.g. MCP evaluation).
 */
export function kernelWorkersAiClient(
	env: KernelWorkersAiEnv,
	context?: KernelGatewayContext | string,
	billingSource?: BillingUsageSource,
	/** The organization's own Workers AI key on Providers pays this model. */
	ownKeyFromProviders = false,
): WorkersAiClient {
	return {
		env,
		ownKeyFromProviders,
		recordOwnKeyUsage: async ({
			organizationId,
			executionId,
			usage,
			callDurationMs,
		}) => {
			if (usage.promptTokens === null || usage.completionTokens === null)
				return;
			await recordProviderKeyUsage({
				db: coreDb(env),
				env,
				request: {
					organizationId,
					executionId,
					inputTokens: usage.promptTokens,
					outputTokens: usage.completionTokens,
					cachedInputTokens: usage.cachedInputTokens,
					callDurationMs,
				},
			});
		},
		authorize: async ({ execution, body }) => {
			const reserved = await reserveKernelBilling(env, {
				context,
				execution,
				body,
				source: billingSource,
			});
			const own = kernelRegionalExecution(reserved);
			return {
				attribution: kernelGatewayMetadata(reserved),
				observeRouterResponse: (response) =>
					observeApiResponse(env, reserved, response),
				reportEndedCall: (usage) =>
					reportApiCall(env, reserved, {
						inputTokens: usage.promptTokens,
						outputTokens: usage.completionTokens,
						cachedInputTokens: usage.cachedInputTokens,
					}),
				...(own?.provider === "workers-ai" &&
				own.transportKind === "direct-https" &&
				reserved.executionId &&
				reserved.organizationId
					? {
							ownKey: {
								execution: own,
								executionId: reserved.executionId,
								organizationId: reserved.organizationId,
								applyCredential: (headers) => {
									applyKernelProviderCredential(reserved, headers);
								},
							},
						}
					: {}),
			};
		},
	};
}
