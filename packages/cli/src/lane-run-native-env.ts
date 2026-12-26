import { join } from "node:path";
import type { AgentTraits } from "./agent-trait-types";
import { laneChildEnv } from "./lane-child-env";
import type { prepareDevinLane } from "./lane-run-devin";
import type { LaneObservation } from "./lane-telemetry";
import { openCodeLaneEnv } from "./opencode-lane-env";
import type { resolveCliSelectors } from "./organization-target";
import type { LoopbackOtlpServer } from "./loopback-otlp-server";
import type { SessionRunDeps } from "./session-run-options";

type LaneAgentCredential = Awaited<
	ReturnType<typeof prepareDevinLane>
>["laneAgent"];

export function nativeLaneEnv({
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
	rateScope,
}: {
	deps: SessionRunDeps;
	traits: AgentTraits;
	target: ReturnType<typeof resolveCliSelectors>;
	configured: boolean;
	executor: string;
	sessionKey: string;
	dir: string;
	sandboxTemp: string;
	laneAgent: LaneAgentCredential;
	otlpServer: LoopbackOtlpServer | undefined;
	label: string;
	stepLogPath: string | undefined;
	receipt: string;
	rateScope: LaneObservation["rateScope"];
}) {
	return {
		...(traits.gatewayChildEnv ? openCodeLaneEnv() : laneChildEnv()),
		...(otlpServer ? otlpServer.env : {}),
		...(deps.admitted && deps.agentIdentity && !traits.sandboxedWorkBridge
			? {
					TEDIX_AGENT_SESSION: deps.agentIdentity.session,
					TEDIX_EXTERNAL_AGENT: deps.agentIdentity.principal,
				}
			: {}),
		...(configured
			? { TEDIX_LANE_AGENT_STORE: deps.configured!.storeDir }
			: {}),
		...(traits.sandboxedWorkBridge
			? {
					TEDIX_DEVIN_LANE_ROOT: deps.cwd ?? process.cwd(),
					TEDIX_DEVIN_HEADLESS: "1",
					TMPDIR: sandboxTemp,
					TMP: sandboxTemp,
					TEMP: sandboxTemp,
					BUN_INSTALL_CACHE_DIR: join(sandboxTemp, "bun-cache"),
					XDG_CACHE_HOME: join(sandboxTemp, "cache"),
					XDG_CONFIG_HOME: dir,
					GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
					GIT_CONFIG_NOSYSTEM: "1",
					TEDIX_AGENT_SESSION: `${executor}:${sessionKey}`,
					// The store alone is not enough: auth only reads it in external-agent mode.
					...(laneAgent
						? {
								TEDIX_LANE_AGENT_STORE: laneAgent.storeDir,
								TEDIX_EXTERNAL_AGENT: "1",
							}
						: {}),
				}
			: {}),
		TEDIX_WORKSPACE: target.workspace || undefined,
		TEDIX_ORGANIZATION: target.organization,
		TEDIX_LANE_ID: sessionKey,
		TEDIX_LANE_LABEL: label,
		...(traits.gatewayChildEnv ? { OPENCODE_DISABLE_AUTOUPDATE: "true" } : {}),
		...(stepLogPath ? { TEDIX_LANE_STEP_LOG: stepLogPath } : {}),
		TEDIX_LANE_TELEMETRY_PATH: receipt,
		TEDIX_LANE_RATE_SCOPE: rateScope ?? "",
		...(deps.admitted ? deps.providerEnv : undefined),
		...(deps.admitted ? deps.testSignInEnv : undefined),
	};
}

export function createLaneCredentialRenewer(
	deps: SessionRunDeps,
	laneAgent: LaneAgentCredential,
) {
	return async () => {
		try {
			if (deps.configured) await deps.configured.renewCredential();
			else if (laneAgent)
				await (
					deps.writeLaneAgentCredential ??
					(await import("./external-agent-credentials"))
						.writeLaneExternalAgentCredential
				)(laneAgent);
		} catch (error) {
			process.stderr.write(`Lane Tedix credential: ${String(error)}\n`);
		}
	};
}
