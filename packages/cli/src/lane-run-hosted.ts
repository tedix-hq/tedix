import { readFileSync } from "node:fs";
import { ReportWorkAgentSessionStatusInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { activityOutcomeText } from "@tedix/api-contract/utils/activity-feed-text";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { AgentRuntime } from "./agent-runtime";
import { boundLaneResultMessage } from "./lane-result-parse";
import { runSessionTurn } from "./lane-session";
import {
	liveContextSamples,
	managedTurnSamples,
} from "./managed-request-samples";
import type { hostedAgentAdapters } from "./t3";
import type { SessionRunDeps } from "./session-run-options";
import { SessionCommandLineError, sessionRunUsage } from "./session-run-usage";
import type { LaneObservation, laneTranscriptReader } from "./lane-telemetry";
import type { reportLaneObservation } from "./lane-run-observations";

export async function runHostedLane(
	executor: LaneObservation["executor"],
	adapter: NonNullable<ReturnType<typeof hostedAgentAdapters.get>>,
	args: string[],
	command: string[],
	options: Map<string, string>,
	deps: SessionRunDeps,
	sendReport: typeof reportLaneObservation,
	scope: string[],
) {
	const projectId = options.get("--project");
	const briefPath = options.get("--brief");
	const workItemId = options.get("--work-item");
	if (args[0] !== "run" || command.length || !briefPath || !projectId)
		throw new SessionCommandLineError(sessionRunUsage);
	for (const option of ["--reasoning", "--permission"])
		if (options.has(option))
			throw new SessionCommandLineError(
				`${option} is not supported for ${executor}; set model effort through --model-options`,
			);
	if (
		workItemId &&
		(!deps.admitted || !deps.managedSession || !deps.sessionKey)
	)
		throw new Error(
			"Use a dispatcher to run accepted Work under its own admitted Attempt",
		);
	const modelOptionsError = "--model-options must be a JSON object";
	let modelOptions: unknown;
	try {
		modelOptions = JSON.parse(options.get("--model-options") ?? "{}");
	} catch {
		throw new Error(modelOptionsError);
	}
	if (!isRecord(modelOptions)) throw new Error(modelOptionsError);

	const brief = readFileSync(briefPath, "utf8");
	const managed =
		(await deps.managedSession?.open()) ??
		(await (async () => {
			const runtime = new AgentRuntime(await adapter.load());
			const session = await runtime.openSession({
				cwd: deps.cwd ?? process.cwd(),
				model: options.get("--model"),
				settings: adapter.parseSettings(modelOptions),
				title: deps.label ?? "Local thread",
			});
			return { runtime, session };
		})());
	const { session } = managed;
	const { sessionId } = session.snapshot();
	const identity = session.identity;
	const startedAt = new Date().toISOString();
	const observed: LaneObservation = {
		executor,
		model: identity?.model ?? null,
		provider: identity?.provider ?? null,
		reasoningEffort: null,
		brief: "",
		startedAt,
		heartbeatAt: startedAt,
		finishedAt: null,
		outcome: null,
		tools: {},
		usage: null,
		finalMessage: "",
		shas: [],
		workItems: workItemId ? [workItemId] : [],
		corrections: [],
		source: "wrapper",
		...(options.has("--rate-scope")
			? { rateScope: options.get("--rate-scope")! }
			: {}),
	};
	const label = (deps.label ?? "Local thread")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120);
	// Status is optional: a rejected report must not stop the turn or settlement.
	const report = async (
		state: "working" | "done" | "error",
		telemetry: LaneObservation,
	) => {
		try {
			await sendReport(
				ReportWorkAgentSessionStatusInputSchema.parse({
					harness: executor,
					sessionKey: sessionId,
					projectId,
					workItemId,
					state,
					label,
					summary: activityOutcomeText(telemetry.finalMessage)
						.replace(/\s+/g, " ")
						.slice(0, 200),
					telemetry,
				}),
				scope,
			);
		} catch (error) {
			process.stderr.write(`Agent observation failed: ${String(error)}\n`);
		}
	};
	let observation: Promise<unknown> | undefined;
	let poll: ReturnType<typeof setInterval> | undefined;
	let watched: string | undefined;
	if (!workItemId && identity?.link) console.log(identity.link);
	let result: Awaited<ReturnType<typeof runSessionTurn>>;
	try {
		result = await runSessionTurn(
			managed,
			brief,
			{
				...deps.managedSession,
				onTurnStarted() {
					deps.managedSession?.onTurnStarted?.();
					if (workItemId) observation = report("working", observed);
				},
			},
			{
				...deps,
				onUsage: (usage, usageSamples, nativeSession) => {
					if (nativeSession !== watched) {
						clearInterval(poll);
						watched = nativeSession;
						const model = observed.model;
						const warn = deps.onContextSamples;
						if (workItemId && deps.admitted && nativeSession && model && warn) {
							const cwd = session.snapshot().cwd;
							const check = () =>
								warn(liveContextSamples(workItemId, cwd, nativeSession, model));
							check();
							poll = setInterval(check, 5000);
						}
					}
					if (usage || usageSamples?.length)
						deps.onRunnerSample?.({
							model: observed.model,
							usage,
							usageSamples,
						});
				},
			},
		);
	} catch (error) {
		await observation;
		await report("error", {
			...observed,
			finishedAt: new Date().toISOString(),
			outcome: "failed",
			finalMessage: String(error),
		});
		throw error;
	} finally {
		clearInterval(poll);
	}
	if (!workItemId) console.log(result.message);
	if (workItemId && deps.admitted && result.usageSamples) {
		result.usageSamples = managedTurnSamples(
			workItemId,
			session.snapshot().cwd,
			result,
		);
	}
	const finishedAt = new Date().toISOString();
	const telemetry: LaneObservation = {
		...observed,
		brief: brief.slice(0, 24000),
		heartbeatAt: finishedAt,
		finishedAt,
		outcome: result.exit === 0 ? "succeeded" : "failed",
		tools: result.tools ?? {},
		usage: result.usage ?? null,
		...(result.usageSamples?.length && { usageSamples: result.usageSamples }),
		finalMessage: boundLaneResultMessage(result.message, true),
	};
	deps.onTelemetry?.(telemetry, result.failure);
	await observation;
	await report(result.exit === 0 ? "done" : "error", telemetry);
	return result.exit;
}
