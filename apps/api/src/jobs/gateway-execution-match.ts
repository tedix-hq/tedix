import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import {
	bedrockExecutionRegion,
	normalizeBedrockModel,
} from "@tedix/api-contract/schemas/bedrock-normalization";
import { readProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { AutoRouterExecutionPolicySchema } from "@tedix/api-contract/schemas/provider-execution-policy";
import type { ProviderExecutionAttemptRow } from "@tedix/db/schema/provider-executions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { AiGatewayLogRow } from "./gateway-log-client";

export function matchesGatewayExecution(
	row: AiGatewayLogRow,
	gatewayId: string,
	accountId: string,
	execution: ProviderExecutionAttemptRow | null,
): boolean {
	if (
		!execution ||
		execution.gatewayAccountId !== accountId ||
		execution.gatewayId !== gatewayId ||
		execution.provider !== row.provider
	)
		return false;
	const time = Date.parse(row.created_at);
	if (
		!Number.isFinite(time) ||
		time < Date.parse(execution.authorizedAt) ||
		time > Date.parse(execution.sendBefore)
	)
		return false;
	const meta = row.metadata ?? {};
	if (
		meta.orgId !== execution.organizationId ||
		(meta.tediId && meta.tediId !== execution.tediId)
	)
		return false;
	const packed = decodeAiGatewayAttribution(meta.attribution);
	if (
		packed?.executionId !== execution.id ||
		(packed.billingReservationId ?? null) !== execution.billingReservationId ||
		(execution.runId && packed.runId !== execution.runId) ||
		(execution.workItemId && packed.workItemId !== execution.workItemId)
	)
		return false;
	if (execution.provider === "workers-ai")
		return row.model === execution.requestModel;
	const path = row.path?.split("?")[0];
	if (execution.provider === "aws-bedrock") {
		if (!path) return false;
		const region = bedrockExecutionRegion(execution);
		const suffix = path.replace(/^\//, "");
		if (execution.apiKind === "bedrock-messages")
			return (
				normalizeBedrockModel(row.model) === execution.requestModel &&
				suffix === `bedrock-mantle/${region}/anthropic/v1/messages`
			);
		// The Gateway logs its own model name (anthropic/claude-sonnet-4.6), not
		// the inference profile id; the Converse path carries the exact id.
		const expected = `bedrock-runtime/${region}/model/${execution.requestModel}/converse`;
		const canonical = suffix.replace(/%3a/gi, ":");
		return canonical === expected || canonical === `${expected}-stream`;
	}
	// The Gemini API path names the model: v1beta/models/<model>:generateContent.
	if (execution.provider === "google-ai-studio") {
		const expected = `v1beta/models/${execution.requestModel}`;
		const canonical = path?.replace(/^\//, "").replace(/%3a/gi, ":");
		return (
			canonical === `${expected}:generateContent` ||
			canonical === `${expected}:streamGenerateContent`
		);
	}
	if (execution.provider === "anthropic" || execution.provider === "openai")
		return (
			row.model === execution.requestModel &&
			path?.replace(/^\//, "") ===
				(execution.provider === "anthropic" ? "v1/messages" : "responses")
		);
	const expected =
		execution.apiKind === "azure-chat"
			? `${execution.providerResource}/${execution.deployment}/chat/completions`
			: `${execution.providerResource}/openai/v1/responses`;
	return (
		path === expected &&
		(row.model === execution.requestModel ||
			row.model === `openai/${execution.requestModel}`)
	);
}

/** Modern native Auto attribution authenticates its original persisted routing policy.
 * Fixed paths retain their original exact matcher and pricing behavior.
 */
export async function matchesAuthenticatedGatewayExecution(
	row: AiGatewayLogRow,
	gatewayId: string,
	accountId: string,
	execution: ProviderExecutionAttemptRow | null,
): Promise<boolean> {
	if (execution?.requestModel !== "cloudflare/auto")
		return matchesGatewayExecution(row, gatewayId, accountId, execution);
	try {
		execution = structuredClone(execution);
		row = structuredClone(row);
		readProviderExecutionIdentity(execution);
		const policy = AutoRouterExecutionPolicySchema.parse(execution.policy);
		if (
			(await sha256Hex(JSON.stringify(policy))) !== execution.policyHash ||
			execution.provider !== "workers-ai" ||
			execution.transportKind !== "gateway-https" ||
			execution.apiKind !== "workers-ai-chat" ||
			row.path !== "/run" ||
			row.request_type !== "run" ||
			row.authentication !== true ||
			row.model !== row.model.trim() ||
			!Number.isFinite(Date.parse(execution.authorizedAt)) ||
			!Number.isFinite(Date.parse(execution.sendBefore)) ||
			Date.parse(execution.sendBefore) <= Date.parse(execution.authorizedAt) ||
			!/^@cf\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(row.model)
		)
			return false;
		if (
			(policy.routing.allowedProviders !== null &&
				!policy.routing.allowedProviders.includes(row.provider)) ||
			(policy.routing.allowedModels !== null &&
				!policy.routing.allowedModels.includes(row.model))
		)
			return false;
		if (
			policy.finite &&
			(policy.finite.authorizedAt !== execution.authorizedAt ||
				policy.finite.sendBefore !== execution.sendBefore)
		)
			return false;
		// Reuse every original account/gateway/time/packed-origin predicate; only the
		// requested Auto selector differs from the concrete native selected model.
		return matchesGatewayExecution(row, gatewayId, accountId, {
			...execution,
			requestModel: row.model,
		});
	} catch {
		return false;
	}
}
