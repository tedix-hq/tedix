import type {
	OrganizationRunnerPolicy,
	RunnerProviders,
} from "../schemas/runner-policy";
import type { RunnerProvider } from "../schemas/runner-providers";

/** Whether the organization switched Tedix credits off: Tedix then runs no AI it bills. */
export function tedixCreditsOff(
	policy: Pick<OrganizationRunnerPolicy, "tedixCredits"> | null | undefined,
): boolean {
	return policy?.tedixCredits === "off";
}

/**
 * Whether an own provider may fall back to a model Tedix pays for. Off by
 * default, and never while Tedix credits are off.
 */
export function tedixFallbackAllowed(
	policy:
		| Pick<OrganizationRunnerPolicy, "providerFallback" | "tedixCredits">
		| null
		| undefined,
): boolean {
	return (
		policy?.providerFallback === "tedix_included" && !tedixCreditsOff(policy)
	);
}

/**
 * The providers in the order sources are tried: those `sourceOrder` names
 * first, in its order, then the rest as listed. Unknown ids are skipped.
 */
export function orderedProviders(
	providers: RunnerProviders,
	sourceOrder: readonly string[] | undefined,
): Array<[string, RunnerProvider]> {
	const named = (sourceOrder ?? []).flatMap((id) => {
		const provider = providers[id];
		return provider ? [[id, provider] as [string, RunnerProvider]] : [];
	});
	const seen = new Set(named.map(([id]) => id));
	return [
		...named,
		...Object.entries(providers).filter(([id]) => !seen.has(id)),
	];
}

/**
 * The policy with every listed provider named in `sourceOrder`, in the order
 * `orderedProviders` gives. Stored policy JSON does not keep key order
 * (Postgres jsonb sorts keys), so a save writes the order out explicitly.
 */
export function withExplicitSourceOrder<
	T extends Pick<OrganizationRunnerPolicy, "providers" | "sourceOrder">,
>(policy: T): T {
	if (!policy.providers) return policy;
	const sourceOrder = orderedProviders(policy.providers, policy.sourceOrder)
		.map(([id]) => id)
		.slice(0, 64);
	return { ...policy, sourceOrder };
}
