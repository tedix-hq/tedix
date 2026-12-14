import * as z from "zod";
import {
	ModelCatalogEntriesSchema,
	findCatalogEntry,
	type ModelCatalogEntry,
	offeredInChat,
	ModelRefSchema,
	PLATFORM_DEFAULT_MODEL_REF,
} from "./model-catalog";
import {
	fallbackPayerAllowed,
	ModelFallbackPolicySchema,
	type ModelFallbackPolicy,
} from "./model-fallback";

export function validateCatalogFallback(
	value: unknown,
	entries: readonly ModelCatalogEntry[],
): ModelFallbackPolicy {
	const policy = ModelFallbackPolicySchema.parse(value);
	for (const [ref, next] of Object.entries(policy.ladder)) {
		for (const candidate of [ref, ...next]) {
			const entry = findCatalogEntry(candidate, entries);
			if (
				!entry ||
				!["azure-openai", "aws-bedrock", "workers-ai", "cloudflare"].includes(
					entry.provider,
				)
			)
				throw new Error(
					"Fallback model is not configured for a supported provider",
				);
		}
	}
	return policy;
}

/**
 * The fallback ladder as the organization's payer choice allows it. A call
 * Tedix pays for never moves to an own key or gateway. An own provider
 * moves to Tedix only when the organization allowed it, and then to the
 * Tedix-paid default models when its ladder names none. Models of a catalog
 * without payers count as Tedix-paid.
 */
export function payerFallbackPolicy(
	policy: ModelFallbackPolicy,
	catalog: Pick<
		ModelCatalogConfig,
		"entries" | "defaults" | "providerFallback"
	>,
): ModelFallbackPolicy {
	const payerOf = (ref: string) =>
		findCatalogEntry(ref, catalog.entries)?.payer ?? "tedix";
	const tedixIncluded = catalog.providerFallback === "tedix_included";
	const targets = [
		...new Set([
			catalog.defaults?.kernelRouteModelRef,
			PLATFORM_DEFAULT_MODEL_REF,
			catalog.defaults?.workersAiModelRef,
		]),
	].filter((ref): ref is string => {
		const entry = ref ? findCatalogEntry(ref, catalog.entries) : undefined;
		return Boolean(
			entry && entry.lifecycle === "active" && payerOf(ref!) === "tedix",
		);
	});
	const ladder: Record<string, string[]> = {};
	for (const ref of new Set([
		...Object.keys(policy.ladder),
		...catalog.entries.map((entry) => entry.ref),
	])) {
		if (!findCatalogEntry(ref, catalog.entries)) continue;
		const from = payerOf(ref);
		const next = (policy.ladder[ref] ?? []).filter(
			(to) =>
				findCatalogEntry(to, catalog.entries) &&
				fallbackPayerAllowed(from, payerOf(to), tedixIncluded),
		);
		if (from === "tenant" && tedixIncluded)
			next.push(...targets.filter((to) => to !== ref && !next.includes(to)));
		if (next.length) ladder[ref] = next.slice(0, 5);
	}
	return { ...policy, ladder };
}

/** An owner-calibrated judge and, optionally, a fixed model approved as equivalent. */
export const JudgeModelPolicySchema = z.strictObject({
	modelRef: ModelRefSchema,
	equivalentModelRef: ModelRefSchema.optional(),
});

/** Published system policy data and its organization-specific Providers projection. */
export const ModelCatalogConfigSchema = z
	.strictObject({
		version: z.literal(1),
		entries: ModelCatalogEntriesSchema,
		fallback: ModelFallbackPolicySchema,
		// Keep the pin even when Providers no longer offers it, so the judge can fail closed.
		judge: JudgeModelPolicySchema.optional(),
		/**
		 * Set on an organization's own catalog: whether a failing own provider
		 * may fall back to a model Tedix pays for. Absent means own providers only.
		 */
		providerFallback: z.enum(["own_only", "tedix_included"]).optional(),
		defaults: z
			.strictObject({
				kernelRouteModelRef: ModelRefSchema.optional(),
				workersAiModelRef: ModelRefSchema.optional(),
				/**
				 * The model a signed-in person's chat turn runs on when they
				 * picked none. It applies only where the organization, and a
				 * picked tedi, may use it. Absent means no chat default.
				 * Scheduled and other unattended turns never use it.
				 */
				personChatModelRef: ModelRefSchema.optional(),
			})
			.optional(),
	})
	.superRefine((config, ctx) => {
		try {
			validateCatalogFallback(config.fallback, config.entries);
		} catch {
			ctx.addIssue({
				code: "custom",
				path: ["fallback"],
				message: "Fallback references must be configured models",
			});
		}
		for (const [key, ref] of Object.entries(config.defaults ?? {})) {
			const entry = ref ? findCatalogEntry(ref, config.entries) : undefined;
			if (
				!entry ||
				(key === "workersAiModelRef" && entry.provider !== "workers-ai") ||
				(key === "personChatModelRef" && !offeredInChat(entry))
			)
				ctx.addIssue({
					code: "custom",
					path: ["defaults", key],
					message:
						key === "personChatModelRef"
							? "Chat default must be a model that chat offers"
							: "Default model must be configured for its provider",
				});
		}
	});
export type ModelCatalogConfig = z.infer<typeof ModelCatalogConfigSchema>;
