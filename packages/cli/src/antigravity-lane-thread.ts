import localExecutorModels from "./local-executor-models.json";
import { antigravityCommand } from "./antigravity-config";
import { AcpAgentAdapter } from "./acp-agent-adapter";
import { acpAgents } from "./acp-agents";

/** Allocates native identity without sending a model turn. */
export async function createAntigravityLaneThread(
	cwd: string,
	model = localExecutorModels.antigravity,
	resume?: string,
	executable?: string,
	setupTimeoutMs?: number,
) {
	const adapter = new AcpAgentAdapter(
		{
			...acpAgents.antigravity,
			command: executable ?? antigravityCommand() ?? "agy",
		},
		setupTimeoutMs === undefined ? undefined : { setupTimeoutMs },
	);
	try {
		const session = await adapter.openSession({
			cwd,
			model,
			settings: {},
			...(resume
				? {
						resume: {
							version: 1 as const,
							sessionId: resume,
							cwd,
							model,
							settings: {},
						},
					}
				: {}),
		});
		const { info } = adapter.metadata(session);
		return {
			thread: {
				id: session.snapshot().sessionId,
				cliVersion: typeof info.version === "string" ? info.version : "unknown",
			},
			model,
			modelProvider: "google",
		};
	} finally {
		await adapter.shutdown();
	}
}
