import type { AcpAgentRow } from "./acp-agent-adapter";
import { antigravityCommand } from "./antigravity-config";

export const acpAgents = {
	antigravity: {
		command: "agy",
		args: ["acp"],
		signIn: "Open Antigravity to connect your account",
		permissionModes: {
			"accept-edits": "accept-edits",
			auto: "auto",
			plan: "plan",
			bypassPermissions: {
				modeId: "default",
				args: ["--dangerously-skip-permissions"],
			},
		},
		model: { fallbackMethod: "session/set_model" },
		cancelGraceMs: 5000,
	},
	devin: {
		command: "devin",
		args: ["acp"],
		env: { DEVIN_SANDBOX: "true" },
		signIn: "Open Devin to connect your account",
		permissionModes: {
			// ACP exposes autonomous/plan; the lane's permission hooks still enforce its allow/deny rules.
			normal: "autonomous",
			"accept-edits": "autonomous",
			smart: "autonomous",
			dangerous: "autonomous",
			autonomous: "autonomous",
		},
		model: { fallbackMethod: "session/set_model" },
		cancelGraceMs: 5000,
	},
} satisfies Record<string, AcpAgentRow>;

export function acpAgentRow(executor: string): AcpAgentRow | undefined {
	if (!(executor in acpAgents)) return undefined;
	const row = acpAgents[executor as keyof typeof acpAgents];
	if (executor === "antigravity") {
		return { ...row, command: antigravityCommand() ?? row.command };
	}
	return row;
}
