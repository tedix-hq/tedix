export interface PersonalAgentIdentity {
	/** Stable persona id, e.g. `simulated-amber-otter`. */
	id: string;
	/** Display name; always starts with "Simulated". */
	name: string;
	/** Session `sub`: the person the agent acts for. */
	userId: string;
	/** Session `agent_id`. */
	agentId: string;
}

export const SIMULATED_PERSONAL_AGENT_IDENTITIES: readonly PersonalAgentIdentity[] =
	[
		{
			id: "simulated-amber-otter",
			name: "Simulated Amber Otter",
			userId: "sim-user-amber-otter",
			agentId: "sim-agent-amber-otter",
		},
		{
			id: "simulated-cobalt-finch",
			name: "Simulated Cobalt Finch",
			userId: "sim-user-cobalt-finch",
			agentId: "sim-agent-cobalt-finch",
		},
		{
			id: "simulated-jade-heron",
			name: "Simulated Jade Heron",
			userId: "sim-user-jade-heron",
			agentId: "sim-agent-jade-heron",
		},
	];
