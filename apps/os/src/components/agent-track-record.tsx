import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";

/**
 * Track record for one connected agent: its most recent review context's
 * reliability and how much reviewed work it rests on. Read-only evidence.
 */
export function AgentTrackRecord({
	organizationId,
	principalId,
}: {
	organizationId: string;
	principalId: string;
}) {
	const contexts = useQuery(
		osQuery.externalAgentIdentity.listReputationContexts.queryOptions({
			input: { organizationId, subjectPrincipalId: principalId, limit: 1 },
		}),
	);
	const context = contexts.data?.[0];
	const reputation = useQuery({
		...osQuery.externalAgentIdentity.getContextualReputation.queryOptions({
			input: { organizationId, subjectPrincipalId: principalId, ...context! },
		}),
		enabled: context !== undefined,
	});
	let text: string | null = null;
	if (contexts.data && !context) text = "No reviewed work yet";
	else if (reputation.data) {
		const { reviewedExecutions, reliabilityLowerBound, effectiveSampleSize } =
			reputation.data;
		text =
			effectiveSampleSize < 3
				? `Not enough reviews yet (${reviewedExecutions} reviewed)`
				: `${Math.round(reliabilityLowerBound * 100)}% reliable at least, from ${reviewedExecutions} reviewed tasks`;
	} else if (contexts.error || reputation.error) text = "Not available";
	if (!text) return null;
	return <span className="block">Track record: {text}</span>;
}
