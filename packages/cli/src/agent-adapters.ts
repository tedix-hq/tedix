import { AcpAgentAdapter } from "./acp-agent-adapter";
import { acpAgentRow, acpAgents } from "./acp-agents";
import { claudeAdapter } from "./claude-agent-adapter";
import { codexAdapter } from "./codex-agent-adapter";
import { cursorAdapter } from "./cursor-agent-adapter";
import { cursorCommand } from "./cursor-config";
import t3Adapter from "./integrations/t3-code/t3-adapter";
import { t3Command } from "./integrations/t3-code/t3-endpoint";
import { openCodeAdapter } from "./opencode-agent-adapter";
import { tediCapabilities } from "./tedi-agent-adapter";
import type { AgentAdapter, AgentCapabilities } from "./agent-adapter";
import type { builtInExecutors } from "./lane-routing";

type AgentId = keyof typeof builtInExecutors;
type InspectableAdapter = Pick<AgentAdapter, "capabilities"> &
	Partial<Pick<AgentAdapter, "probe">>;

export function agentAdapters() {
	const timeoutMs = 5_000;
	const cursor = cursorCommand() ?? "agent";
	const local = {
		codex: [codexAdapter({ requestTimeoutMs: timeoutMs }), "codex"],
		"claude-code": [claudeAdapter({ requestTimeoutMs: timeoutMs }), "claude"],
		opencode: [openCodeAdapter({ setupTimeoutMs: timeoutMs }), "opencode"],
		cursor: [
			cursorAdapter({ executable: cursor, setupTimeoutMs: timeoutMs }),
			cursor,
		],
		// These probes require issuing a credential or selecting a session.
		t3: [{ capabilities: t3Adapter.capabilities }, t3Command()],
		tedi: [{ capabilities: tediCapabilities }, undefined],
	} satisfies Record<
		Exclude<AgentId, keyof typeof acpAgents>,
		[InspectableAdapter, string | undefined]
	>;
	const adapters = new Map<string, [InspectableAdapter, string | undefined]>(
		Object.entries(local),
	);
	for (const [id, row] of Object.entries(acpAgents)) {
		const resolved = acpAgentRow(id) ?? row;
		adapters.set(id, [
			new AcpAgentAdapter(resolved, { setupTimeoutMs: timeoutMs }),
			resolved.command,
		]);
	}
	return adapters;
}

let capabilities: Map<string, AgentCapabilities> | undefined;

/** Read the same adapter declarations as doctor, without opening sessions or probing providers. */
export function agentCapabilities(executor: string) {
	capabilities ??= new Map(
		[...agentAdapters()].map(([id, [adapter]]) => [id, adapter.capabilities()]),
	);
	return capabilities.get(executor);
}
