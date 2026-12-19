import {
	type AiGatewayTransport,
	type ProviderBeforeDispatch,
	resolveAiGatewayTransport,
} from "./gateway-transport";
import type { WorkersAiTransportEnv } from "./transport-types";

/** Resolve the AI Gateway id (the dedicated LLM gateway). */
export function gatewayId(env: WorkersAiTransportEnv): string | undefined {
	return env.AI_GATEWAY_LLM_ID?.trim() || undefined;
}
/**
 * Resolve the gateway transport for Workers AI, or `null` when the gateway path
 * is not fully configured (→ the `env.AI.run` binding fallback).
 *
 * Over HTTPS the gateway's workers-ai passthrough additionally needs a
 * Workers-AI BYOK token (`Authorization`); over the Workers AI binding the
 * channel authenticates the account itself, so no token is involved at all.
 */
export function workersAiGatewayTransport(
	env: WorkersAiTransportEnv,
	beforeDispatch?: ProviderBeforeDispatch,
): AiGatewayTransport | null {
	const gateway = gatewayId(env);
	if (!gateway) return null;
	const transport = resolveAiGatewayTransport(
		env,
		gateway,
		"workers-ai",
		beforeDispatch,
	);
	if (transport?.kind === "https" && !env.CF_WORKERS_AI_TOKEN?.trim()) {
		return null;
	}
	return transport;
}

/** True when the AI Gateway path (binding or HTTPS) can serve Workers AI. */
export function usingWorkersAiGateway(env: WorkersAiTransportEnv): boolean {
	return workersAiGatewayTransport(env) !== null;
}

/**
 * The attribution to actually send, or `undefined` when there is none. An EMPTY
 * record is undefined too: a blank `cf-aig-metadata` header is worse than no
 * header — it is an attribution tag that attributes nothing.
 */
export function presentAttribution(
	attribution: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!attribution) return undefined;
	return Object.keys(attribution).length > 0 ? attribution : undefined;
}
