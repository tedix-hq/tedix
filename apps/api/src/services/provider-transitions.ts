import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
import type { AuthorizeRuntimeInferenceResponse } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { DbClient } from "@tedix/db/client";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";

type Denied = Extract<AuthorizeRuntimeInferenceResponse, { allowed: false }>;

/**
 * One move of a call from the provider admission tried to the next one:
 * between the organization's own keys, or from an own key to Tedix's account.
 */
export type ProviderTransition = {
	fromProvider: string;
	toProvider: string;
	fromPayer: ModelPayer;
	toPayer: ModelPayer;
	/** The admission refusal, or `provider_failed` when the sent call failed. */
	reason: Denied["code"] | "provider_failed";
};

/**
 * Write one audit row per provider move of a call, with the provider and
 * payer before and after. The row id derives from the call's idempotency
 * key, so a retried admission does not write the move twice.
 */
export async function recordProviderTransitions(
	db: DbClient,
	input: {
		organizationId: string;
		idempotencyKey: string;
		model: string;
		transitions: readonly ProviderTransition[];
	},
) {
	for (const [index, step] of input.transitions.entries()) {
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(
				`${input.organizationId}\n${input.idempotencyKey}\n${index}`,
			),
		);
		await insertAuditEvent(db, {
			id: `provider-transition:${[...new Uint8Array(digest)]
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("")}`,
			organizationId: input.organizationId,
			actorId: "inference-admission",
			actorType: "service",
			action: "provider.transition",
			resourceType: "provider_execution",
			resourceId: input.idempotencyKey,
			metadata: { ...step, model: input.model, ordinal: index + 1 },
			ignoreDuplicates: true,
		});
	}
}
