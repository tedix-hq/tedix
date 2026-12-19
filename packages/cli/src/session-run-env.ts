import type { executionSettings } from "@tedix/api-contract/schemas/runner-routing";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpLaneState } from "./acp-lane-session";
import type { AgentTraits } from "./agent-trait-types";
import { prepareDevinLane } from "./lane-run-devin";
import { nativeLaneEnv } from "./lane-run-native-env";
import { startLaneOtlp } from "./lane-run-observations";
import type { LaneObservation } from "./lane-telemetry";
import type { readSessionOptions, SessionRunDeps } from "./session-run-options";

export async function prepareSessionEnvironment({
	acpState,
	configured,
	deps,
	executor,
	label,
	options,
	scope,
	sessionKey,
	settings,
	target,
	telemetry,
	traits,
}: {
	acpState: AcpLaneState | undefined;
	configured: boolean;
	deps: SessionRunDeps;
	executor: LaneObservation["executor"];
	label: string;
	options: Map<string, string>;
	scope: string[];
	sessionKey: string;
	settings: ReturnType<typeof executionSettings>;
	target: ReturnType<typeof readSessionOptions>["target"];
	telemetry: LaneObservation;
	traits: AgentTraits;
}) {
	const acpKey = JSON.stringify({
		executor,
		sessionKey,
		cwd: deps.cwd ?? process.cwd(),
		model: telemetry.model,
		settings,
		scope: deps.childScope,
		identity: deps.agentIdentity,
		workItem: options.get("--work-item"),
		selectors: scope,
		workspace: target.workspace,
		organization: target.organization,
	});
	if (
		acpState &&
		(acpState.closing || (acpState.key && acpState.key !== acpKey))
	)
		throw new Error(
			"ACP session cannot change its admitted identity or execution settings",
		);
	const reusingAcp = !!acpState?.directory;
	const dir = acpState?.directory ?? mkdtempSync(join(tmpdir(), "tedix-lane-"));
	if (acpState) {
		acpState.key = acpKey;
		acpState.directory = dir;
	}
	const outputDirectory = deps.detachedOutputDirectory ?? dir;
	const receipt = join(dir, "telemetry.json");
	const stepLogPath =
		deps.onAgentStep && traits.stepLog ? join(dir, "steps.jsonl") : undefined;
	const { sandboxTemp, bridge, laneAgent } = await prepareDevinLane(
		dir,
		executor,
		sessionKey,
		options,
		target,
		deps,
		traits.sandboxedWorkBridge,
		reusingAcp,
	);
	const { otlpServer, otlpBefore } = await startLaneOtlp(
		acpState,
		configured,
		telemetry,
	);
	const env = nativeLaneEnv({
		deps,
		traits,
		target,
		configured,
		executor,
		sessionKey,
		dir,
		sandboxTemp,
		laneAgent,
		otlpServer,
		label,
		stepLogPath,
		receipt,
		rateScope: telemetry.rateScope,
	});
	return {
		dir,
		outputDirectory,
		receipt,
		stepLogPath,
		bridge,
		laneAgent,
		otlpServer,
		otlpBefore,
		env,
	};
}
