const AGENT_HARNESS_NAMES: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude",
	claude: "Claude",
	t3: "T3",
	opencode: "OpenCode",
	antigravity: "Antigravity",
	tedi: "Tedis",
};

/** The agent name that Compute and `tedix usage agents` group a harness under. */
export function agentHarnessName(harness: string): string {
	return AGENT_HARNESS_NAMES[harness] ?? harness;
}
