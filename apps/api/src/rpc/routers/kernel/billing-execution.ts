import type { ProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import type {
	AdmittedProviderRate,
	AuthorizeRuntimeInferenceResponse,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { applyProviderApiKey } from "@tedix/workers-ai/gateway-transport";
import type { KernelGatewayContext } from "./gateway-attribution";

// Keep transport credentials out of serialized gateway attribution.
const providerCredentials = new WeakMap<
	KernelGatewayContext,
	{
		apiKey: string;
		execution: ProviderExecutionIdentity;
		ownKey: boolean;
		headers?: Record<string, string>;
	}
>();
const providerRates = new WeakMap<KernelGatewayContext, AdmittedProviderRate>();
const providerKeys = new WeakMap<
	KernelGatewayContext,
	{
		accessKeyId: string;
		secretAccessKey: string;
		execution: ProviderExecutionIdentity;
	}
>();

export function bindKernelExecution(
	context: KernelGatewayContext,
	decision: Extract<AuthorizeRuntimeInferenceResponse, { allowed: true }>,
	execution: ProviderExecutionIdentity,
) {
	if (decision.providerRate) providerRates.set(context, decision.providerRate);
	if (decision.providerAwsCredentials && decision.providerExecution)
		providerKeys.set(context, {
			...decision.providerAwsCredentials,
			execution: decision.providerExecution,
		});
	if (decision.providerApiKey)
		providerCredentials.set(context, {
			apiKey: decision.providerApiKey,
			execution: decision.providerExecution ?? execution,
			ownKey: Boolean(decision.providerKeyId),
			headers: decision.providerHeaders,
		});
}

export function kernelRegionalExecution(context: KernelGatewayContext) {
	return providerCredentials.get(context)?.execution;
}

export function kernelOwnKeyExecution(context: KernelGatewayContext) {
	const credential = providerCredentials.get(context);
	return credential?.ownKey ? credential.execution : undefined;
}

export function applyKernelGatewayCredential(
	context: KernelGatewayContext,
	headers: Headers,
): boolean {
	const key = providerCredentials.get(context);
	if (key?.execution.apiKind !== "tenant-chat" || !key.ownKey) return false;
	headers.set("authorization", `Bearer ${key.apiKey}`);
	for (const [name, value] of Object.entries(key.headers ?? {}))
		headers.set(name, value);
	return true;
}

/** The organization's own AWS key admission chose for this Bedrock send. */
export function kernelBedrockOwnKey(context: KernelGatewayContext) {
	return providerKeys.get(context) ?? null;
}

/** The governed rate admission resolved for this send, for `cf-aig-custom-cost`. */
export function kernelProviderRate(context: KernelGatewayContext) {
	return providerRates.get(context);
}

export function applyKernelProviderCredential(
	context: KernelGatewayContext,
	headers: Headers,
): boolean {
	const key = providerCredentials.get(context);
	if (!key) return false;
	applyProviderApiKey(headers, {
		provider: key.execution.provider,
		apiKey: key.apiKey,
		ownKey: key.ownKey,
	});
	return true;
}
