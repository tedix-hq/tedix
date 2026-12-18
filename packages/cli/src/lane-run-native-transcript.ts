import { readFileSync } from "node:fs";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { AgentTraits } from "./agent-trait-types";
import { laneAgentSteps } from "./lane-steps";
import type { LaneObservation, laneTranscriptReader } from "./lane-telemetry";
import type { SessionRunDeps } from "./session-run-options";

export function createLaneTranscriptLocator(
	options: Map<string, string>,
	transcriptReader: ReturnType<typeof laneTranscriptReader>,
	env: NodeJS.ProcessEnv,
	cwd: string | undefined,
) {
	return (key?: string) =>
		options.get("--transcript") ??
		(key && transcriptReader?.locate(key, env, cwd));
}

export async function readNativeTurnTelemetry({
	telemetry,
	exitCode,
	deps,
	traits,
	nativeName,
	turnEmittedMessage,
	command,
	nativeId,
	sessionKey,
	useTranscript,
	findTranscript,
	claudeJson,
	transcriptReader,
	options,
	receipt,
}: {
	telemetry: LaneObservation;
	exitCode: number;
	deps: SessionRunDeps;
	traits: AgentTraits;
	nativeName: Parameters<typeof laneAgentSteps>[0];
	turnEmittedMessage: boolean;
	command: string[];
	nativeId: string | undefined;
	sessionKey: string;
	useTranscript: boolean;
	findTranscript: (key?: string) => string | undefined;
	claudeJson: boolean;
	transcriptReader: ReturnType<typeof laneTranscriptReader>;
	options: Map<string, string>;
	receipt: string;
}) {
	let turnChecksFailed = false;
	try {
		if (
			traits.emitFinalMessageStep &&
			deps.onAgentStep &&
			!turnEmittedMessage &&
			telemetry.finalMessage
		) {
			try {
				for (const step of laneAgentSteps(nativeName, {
					type: "message",
					text: telemetry.finalMessage,
				}))
					deps.onAgentStep(step);
			} catch {
				/* The run's log never affects the run. */
			}
		}
		if (traits.sandboxedWorkBridge) {
			const { devinSessionIds } = await import("./devin-lane-thread");
			if (
				!(
					await devinSessionIds(deps.cwd ?? process.cwd(), command[0]!)
				).includes(nativeId ?? sessionKey)
			)
				throw new Error("Devin resumed session was not found in this worktree");
		}
		const path = useTranscript ? findTranscript(nativeId) : undefined;
		if (deps.sessionKey && claudeJson && !path) {
			exitCode = 1;
			telemetry.finalMessage =
				"Native Claude transcript is unavailable; result needs reconciliation";
		}
		if (path && transcriptReader) {
			const { parseLaneTranscript } = await import("./lane-telemetry");
			const parsed = await parseLaneTranscript(
				path,
				transcriptReader.harness,
				deps.usageSince,
			);
			if (deps.sessionKey && parsed.sessionKey !== deps.sessionKey) {
				exitCode = 1;
				throw new Error(
					"Native transcript identity differs from the admitted session",
				);
			}
			telemetry = {
				...parsed.telemetry,
				finalMessage: parsed.telemetry.finalMessage || telemetry.finalMessage,
				brief: telemetry.brief,
				source: "wrapper",
				rateScope: telemetry.rateScope,
				workItems: [
					...new Set([...telemetry.workItems, ...parsed.telemetry.workItems]),
				],
			};
		} else if (options.has("--telemetry"))
			telemetry = LaneTelemetryInputSchema.parse(
				JSON.parse(readFileSync(options.get("--telemetry")!, "utf8")),
			);
		else {
			try {
				telemetry = LaneTelemetryInputSchema.parse(
					JSON.parse(readFileSync(receipt, "utf8")),
				);
			} catch {}
		}
	} catch (error) {
		if (deps.sessionKey || traits.sandboxedWorkBridge) {
			deps.onFailure?.(error, "result_validation");
			exitCode = 1;
			turnChecksFailed = true;
		}
		process.stderr.write(`Lane transcript: ${String(error)}\n`);
	}
	return { telemetry, exitCode, turnChecksFailed };
}
