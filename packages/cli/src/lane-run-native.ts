import type { executionSettings } from "@tedix/api-contract/schemas/runner-routing";
import type { acpAgentRow } from "./acp-agents";
import type { AgentTraits } from "./agent-trait-types";
import { createAntigravityLaneThread } from "./antigravity-lane-thread";
import { laneAgentExecutable, prepareLaneAgent } from "./lane-agent";
import type { LaneObservation } from "./lane-telemetry";
import type { resolveCliSelectors } from "./organization-target";
import type { SessionRunDeps } from "./session-run-options";

export async function prepareNativeLane(
	args: string[],
	command: string[],
	options: Map<string, string>,
	deps: SessionRunDeps,
	executor: LaneObservation["executor"],
	target: ReturnType<typeof resolveCliSelectors>,
	traits: AgentTraits,
	settings: ReturnType<typeof executionSettings>,
	acpRow: ReturnType<typeof acpAgentRow>,
) {
	if (traits.sandboxedWorkBridge) {
		const { assertDevinProjectHooks } = await import("./devin-lane-security");
		await assertDevinProjectHooks(deps.cwd ?? process.cwd());
	}
	const devinThreadModule = traits.sandboxedWorkBridge
		? await import("./devin-lane-thread")
		: undefined;
	const antigravityThread =
		traits.precreatesAcpThread && !deps.sessionKey
			? await createAntigravityLaneThread(
					deps.cwd ?? process.cwd(),
					options.get("--model"),
				)
			: undefined;
	const binary = laneAgentExecutable(executor);
	const adapterOnly = Boolean(binary);
	const standaloneAgent =
		args[0] === "run" &&
		options.has("--brief") &&
		binary &&
		!deps.nativeAgent &&
		adapterOnly
			? await prepareLaneAgent(
					executor,
					deps.cwd ?? process.cwd(),
					command[0] ?? binary,
					traits.stripModelVariant
						? options.get("--model")?.split("#")[0]
						: options.get("--model"),
					adapterOnly ? deps.sessionKey : undefined,
					{
						TEDIX_WORKSPACE: target.workspace || undefined,
						TEDIX_ORGANIZATION: target.organization,
					},
					settings,
					{
						inspectStall:
							deps.confirmProviderStallSafe &&
							(async (input) =>
								(await deps.confirmProviderStallSafe!(input))
									? "clean"
									: "unknown"),
					},
				)
			: undefined;
	const nativeAgent = deps.nativeAgent?.agent ?? standaloneAgent?.agent;
	const nativeThread =
		standaloneAgent ??
		antigravityThread ??
		(traits.sandboxedWorkBridge && !deps.sessionKey
			? await devinThreadModule!.createDevinLaneThread(
					deps.cwd ?? process.cwd(),
					command[0] ?? acpRow?.command ?? executor,
					options.get("--model"),
				)
			: undefined);
	return { nativeAgent, nativeThread, standaloneAgent };
}
