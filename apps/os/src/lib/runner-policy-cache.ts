import type { QueryClient } from "@tanstack/react-query";
import type { RunnerPolicyRevision } from "@tedix/api-contract/schemas/runner-policy";
import { osQuery } from "@/lib/os-query-options";

export const pacingPolicyInput = {
	includeTemporaryPaceLead: true,
	includeLimits: true,
};

export function runnerPolicyQueryOptions(includeTemporaryPaceLead = false) {
	const endpoint = osQuery.dispatcherHealth.getRunnerPolicy;
	return includeTemporaryPaceLead
		? endpoint.queryOptions({ input: pacingPolicyInput })
		: endpoint.queryOptions();
}

export async function publishSavedRunnerPolicy(
	queryClient: QueryClient,
	saved: RunnerPolicyRevision,
	includeTemporaryPaceLead = false,
) {
	const { queryKey } = runnerPolicyQueryOptions(includeTemporaryPaceLead);
	// A read started before the save can still return the previous revision.
	await queryClient.cancelQueries({ queryKey, exact: true });
	queryClient.setQueryData(queryKey, (previous) =>
		previous?.current && previous.current.revision > saved.revision
			? previous
			: { current: saved },
	);
	// Read the other projection from the server so it keeps its own pacing fields.
	await queryClient.invalidateQueries({
		queryKey: runnerPolicyQueryOptions(!includeTemporaryPaceLead).queryKey,
		exact: true,
	});
}
