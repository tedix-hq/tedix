import type { z } from "zod";
import { ORPCError } from "@orpc/server";
import { objectSpanTelemetry, tracedAi } from "../lib/traced-ai";
import {
	billingPolicyDenialCode,
	type BillingPolicyDenialCode,
} from "../rpc/routers/kernel/billing-reservation";
import {
	kernelSpanContext,
	type KernelGatewayContext,
} from "../rpc/routers/kernel/gateway-attribution";
import {
	structuredKernelModels,
	type KernelEnv,
} from "../rpc/routers/kernel/llm";

const sourceDenials = new Set([
	"provider_spend_limit_reached",
	"provider_key_unavailable",
	"model_route_unavailable",
	"eu_provider_route_required",
	"eu_provider_credential_required",
]);

function admissionDenial(error: unknown) {
	for (let current = error; current instanceof Error; current = current.cause)
		if (current instanceof ORPCError && current.code === "FORBIDDEN")
			return billingPolicyDenialCode(current);
	return null;
}

export async function generateAdmittedObject<Schema extends z.ZodType>(
	env: KernelEnv,
	attribution: KernelGatewayContext & { organizationId: string; runId: string },
	input: {
		schema: Schema;
		functionId: string;
		system: string;
		prompt: string;
		maxOutputTokens: number;
		modelRef?: string;
		/** Why no model was admitted, when the result is null for that reason. */
		onDenied?: (code: BillingPolicyDenialCode) => void;
	},
): Promise<{ object: z.infer<Schema>; modelRef: string } | null> {
	const abortSignal = AbortSignal.timeout(20_000);
	for await (const selected of structuredKernelModels(
		env,
		attribution,
		input.modelRef,
	)) {
		abortSignal.throwIfAborted();
		try {
			const { object } = await tracedAi.generateObject({
				model: selected.model,
				output: "object",
				schema: input.schema,
				system: input.system,
				prompt: input.prompt,
				maxOutputTokens: input.maxOutputTokens,
				maxRetries: 0,
				abortSignal,
				telemetry: objectSpanTelemetry(
					input.functionId,
					kernelSpanContext(attribution),
				),
			});
			return {
				object: input.schema.parse(object),
				modelRef: selected.modelRef,
			};
		} catch (error) {
			// Only server admission errors let us consider another source.
			const denial = admissionDenial(error);
			if (!denial) throw error;
			input.onDenied?.(denial);
			if (!sourceDenials.has(denial)) return null;
		}
	}
	return null;
}
