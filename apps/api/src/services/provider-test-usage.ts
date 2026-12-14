import type { ResidencyDestination } from "./data-residency";

export type ProviderTestUsage = { inputTokens: number; outputTokens: number };

/**
 * What an admin test call (the Test button or the daily connection check)
 * must pass before it is sent, and how its usage is recorded. The test runs
 * on the organization's own key or gateway, so the organization pays it.
 */
export interface ProviderTestGuard {
	/** Why the call may not be sent to this destination, or null. */
	admit(destination: ResidencyDestination): Promise<string | null>;
	/** Write the tenant-paid ledger row of the answered call. */
	record(
		destination: ResidencyDestination,
		usage: ProviderTestUsage,
	): Promise<void>;
}

const count = (value: unknown) =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: 0;

/** Token counts of an answered test call, in any of the vendors' shapes. */
export function testCallUsage(body: unknown): ProviderTestUsage | null {
	if (!body || typeof body !== "object") return null;
	const root = body as Record<string, Record<string, unknown> | undefined>;
	const usage = root.usage ?? (root.result?.usage as typeof root.usage);
	const google = root.usageMetadata;
	const inputTokens = count(
		usage?.input_tokens ??
			usage?.prompt_tokens ??
			usage?.inputTokens ??
			google?.promptTokenCount,
	);
	const outputTokens = count(
		usage?.output_tokens ??
			usage?.completion_tokens ??
			usage?.outputTokens ??
			google?.candidatesTokenCount,
	);
	return inputTokens + outputTokens > 0 ? { inputTokens, outputTokens } : null;
}
