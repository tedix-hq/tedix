import { readFileSync, existsSync } from "node:fs";
import {
	ReportWorkAgentSessionStatusInputSchema,
	LaneTelemetryInputSchema,
	WorkAgentSessionHarnessSchema,
} from "@tedix/api-contract/schemas/work-agent-sessions";
import { activityOutcomeText } from "@tedix/api-contract/utils/activity-feed-text";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { agentTraits } from "./agent-traits";
import localExecutorModels from "./local-executor-models.json";
import { toolUsageLabel } from "./lane-run-devin";
import type { AcpLaneState } from "./acp-lane-session";
import type {
	OtlpLaneSnapshot,
	LoopbackOtlpServer,
} from "./otel-lane-telemetry";
import type { executionSettings } from "@tedix/api-contract/schemas/runner-routing";
import type { AgentTraits } from "./agent-traits";
import type { SessionRunDeps } from "./session-run-options";
import type { LaneObservation, laneTranscriptReader } from "./lane-telemetry";

export async function reportLaneObservation(
	input: Record<string, unknown>,
	scope: string[],
) {
	const { createLaneReporter } = await import("./lane-reporter");
	const reporter = createLaneReporter();
	try {
		return await reporter.report(input, scope);
	} finally {
		await reporter.close();
	}
}

export async function reportSavedLaneObservation(
	options: Map<string, string>,
	scope: string[],
	sendReport: typeof reportLaneObservation,
) {
	const flag = options.has("--input-file") ? "--input-file" : "--input";
	const source =
		flag === "--input-file"
			? readFileSync(options.get(flag)!, "utf8")
			: (options.get(flag) ?? "{}");
	let input: unknown;
	try {
		input = JSON.parse(source);
	} catch {
		throw new Error(`${flag} must be a JSON object`);
	}
	if (!isRecord(input)) throw new Error(`${flag} must be a JSON object`);

	const path = options.get("--lane-transcript");
	const harness = WorkAgentSessionHarnessSchema.safeParse(input.harness).data;
	if (path && harness && agentTraits(harness).transcripts) {
		try {
			const { parseLaneTranscript } = await import("./lane-telemetry");
			const parsed = await parseLaneTranscript(path, harness);
			const rateScope =
				options.get("--rate-scope") ??
				(isRecord(input.telemetry) ? input.telemetry.rateScope : undefined) ??
				process.env.TEDIX_LANE_RATE_SCOPE;
			input.telemetry = {
				...parsed.telemetry,
				source: "hook",
				...(rateScope ? { rateScope } : {}),
				...(input.state === "working"
					? { finishedAt: null, outcome: null }
					: {}),
			};
		} catch {
			/* Keep the status when a transcript is not available yet. */
		}
	}
	console.log(
		JSON.stringify(
			await sendReport(
				ReportWorkAgentSessionStatusInputSchema.parse(input),
				scope,
			),
		),
	);
	return 0;
}

export function createLaneObservation({
	executor,
	options,
	deps,
	traits,
	nativeThread,
	settings,
	startedAt,
	projectId,
	scope,
	sendReport,
}: {
	executor: LaneObservation["executor"];
	options: Map<string, string>;
	deps: SessionRunDeps;
	traits: AgentTraits;
	nativeThread:
		| { model?: string | null; modelProvider?: string | null }
		| undefined;
	settings: ReturnType<typeof executionSettings>;
	startedAt: string;
	projectId: string;
	scope: string[];
	sendReport: typeof reportLaneObservation;
}) {
	const defaultLocalModel = traits.usesDefaultLocalModel
		? ((localExecutorModels as Record<string, string>)[executor] ?? null)
		: null;
	const telemetry: LaneObservation = {
		executor: executor as LaneObservation["executor"],
		model: nativeThread?.model ?? options.get("--model") ?? defaultLocalModel,
		provider:
			deps.configured?.provider ??
			(traits.providerFromModelPrefix
				? (nativeThread?.modelProvider ??
					options.get("--model")?.split("/")[0] ??
					null)
				: (traits.provider ?? null)),
		reasoningEffort:
			!traits.supportsReasoningEffort || settings.effort === "model-default"
				? null
				: (settings.effort ?? null),
		brief: options.has("--brief")
			? readFileSync(options.get("--brief")!, "utf8").slice(0, 24000)
			: "",
		startedAt,
		heartbeatAt: startedAt,
		finishedAt: null,
		outcome: null,
		tools: {},
		usage: null,
		finalMessage: "",
		shas: [],
		workItems: options.has("--work-item") ? [options.get("--work-item")!] : [],
		corrections: [],
		source: "wrapper",
		...(options.has("--rate-scope")
			? { rateScope: options.get("--rate-scope")! }
			: process.env.TEDIX_LANE_RATE_SCOPE
				? { rateScope: process.env.TEDIX_LANE_RATE_SCOPE }
				: {}),
	};
	const label = (
		deps.label?.trim() ||
		(options.has("--work-item")
			? ""
			: /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(telemetry.brief)?.[1] ||
				telemetry.brief)
	)
		.replace(/\s+/g, " ")
		.slice(0, 120);
	const observationInput = (key: string, observed: LaneObservation) => ({
		harness: executor,
		sessionKey: key,
		projectId,
		...(options.has("--work-item")
			? { workItemId: options.get("--work-item") }
			: {}),
		state:
			observed.outcome === "failed"
				? "error"
				: observed.finishedAt
					? "done"
					: "working",
		label,
		summary: activityOutcomeText(observed.finalMessage)
			.replace(/\s+/g, " ")
			.slice(0, 200),
		telemetry: LaneTelemetryInputSchema.parse(observed),
	});
	const report = (key: string, observed: LaneObservation) =>
		sendReport(observationInput(key, observed), scope);
	return { telemetry, label, observationInput, report };
}

export async function importLaneObservation(
	options: Map<string, string>,
	transcriptReader: ReturnType<typeof laneTranscriptReader>,
	telemetry: LaneObservation,
	apply: boolean,
	report: ReturnType<typeof createLaneObservation>["report"],
) {
	if (!options.has("--transcript") || !transcriptReader)
		throw new Error("Import needs a Codex, Claude or Antigravity transcript");
	const { parseLaneTranscript } = await import("./lane-telemetry");
	const parsed = await parseLaneTranscript(
		options.get("--transcript")!,
		transcriptReader.harness,
	);
	telemetry = {
		...parsed.telemetry,
		...(telemetry.rateScope ? { rateScope: telemetry.rateScope } : {}),
	};
	console.log(
		JSON.stringify(
			apply
				? await report(parsed.sessionKey, telemetry)
				: { dryRun: true, sessionKey: parsed.sessionKey, telemetry },
		),
	);
	return 0;
}

export async function startLaneOtlp(
	acpState: AcpLaneState | undefined,
	configured: boolean,
	telemetry: LaneObservation,
) {
	const otlpServer =
		acpState?.telemetry ??
		((configured || process.env.TEDIX_LANE_OTEL === "1") &&
		!process.env.OTEL_EXPORTER_OTLP_ENDPOINT
			? await (
					await import("./otel-lane-telemetry")
				).startLoopbackOtlpServer(telemetry.model)
			: undefined);
	if (acpState) acpState.telemetry = otlpServer;
	const otlpBefore = otlpServer
		? structuredClone(otlpServer.snapshot())
		: undefined;
	return { otlpServer, otlpBefore };
}

export async function finishLaneUsage(
	telemetry: LaneObservation,
	otlpServer: LoopbackOtlpServer | undefined,
	otlpBefore: OtlpLaneSnapshot | undefined,
	acpState: AcpLaneState | undefined,
	configured: boolean,
	deps: SessionRunDeps,
	claudeResultUsage: LaneObservation["usage"],
	codexStreamUsage: LaneObservation["usage"],
	codexStreamSamples: NonNullable<LaneObservation["usageSamples"]>,
) {
	if (otlpServer) {
		if (!acpState) await otlpServer.close();
		const otlp = otlpServer.snapshot();
		if (otlp.usage && otlpBefore?.usage)
			otlp.usage = {
				input: otlp.usage.input - otlpBefore.usage.input,
				output: otlp.usage.output - otlpBefore.usage.output,
				cached: otlp.usage.cached - otlpBefore.usage.cached,
				reasoning: otlp.usage.reasoning - otlpBefore.usage.reasoning,
			};
		if (otlp.usageSamples)
			otlp.usageSamples = otlp.usageSamples.slice(
				otlpBefore?.usageSamples?.length ?? 0,
			);
		const otlpTools: Record<string, number> = {};
		for (const [name, total] of Object.entries(otlp.tools)) {
			const count = total - (otlpBefore?.tools[name] ?? 0);
			if (count <= 0) continue;
			const label = toolUsageLabel(name);
			otlpTools[label] = (otlpTools[label] ?? 0) + count;
		}
		otlp.tools = otlpTools;
		if (!telemetry.model && otlp.model) telemetry.model = otlp.model;
		if (otlp.provider && (!telemetry.provider || configured))
			telemetry.provider = otlp.provider;
		if (!telemetry.usage && otlp.usage) {
			telemetry.usage = otlp.usage;
			if (otlp.usageSamples) telemetry.usageSamples = otlp.usageSamples;
		}
		if (!Object.keys(telemetry.tools).length && Object.keys(otlp.tools).length)
			telemetry.tools = otlp.tools;
	}
	if (!telemetry.usage && claudeResultUsage)
		telemetry.usage = claudeResultUsage;
	if (!telemetry.usage && codexStreamUsage && deps.usageSince === undefined)
		telemetry.usage = codexStreamUsage;
	if (
		!telemetry.usageSamples &&
		deps.usageSince === undefined &&
		codexStreamSamples.length &&
		codexStreamSamples.length <= 10000
	)
		telemetry.usageSamples = codexStreamSamples;
}

export function createLaneHeartbeat(
	deps: SessionRunDeps,
	report: ReturnType<typeof createLaneObservation>["report"],
	sessionKey: string,
) {
	let heartbeat: Promise<unknown> | undefined;
	return {
		pending: () => heartbeat,
		start: (getTelemetry: () => LaneObservation, heartbeatMs: number) => {
			// An admitted Attempt's lease is the lane's liveness signal, renewed by
			// the shared lease renewer; this owner-side status report grants no
			// authority, so admitted runs skip the notice entirely.
			return deps.admitted
				? undefined
				: setInterval(() => {
						if (heartbeat) return;
						heartbeat = report(sessionKey, {
							...getTelemetry(),
							heartbeatAt: new Date().toISOString(),
						})
							.catch((error) =>
								process.stderr.write(`Lane heartbeat: ${String(error)}\n`),
							)
							.finally(() => {
								heartbeat = undefined;
							});
					}, heartbeatMs);
		},
	};
}

export function createUsageSampler(
	deps: SessionRunDeps,
	otlpServer: LoopbackOtlpServer | undefined,
	otlpBefore: OtlpLaneSnapshot | undefined,
	useTranscript: boolean,
	transcriptReader: ReturnType<typeof laneTranscriptReader>,
	findTranscript: (key?: string) => string | undefined,
	read: () => {
		telemetry: LaneObservation;
		claudeResultUsage: LaneObservation["usage"];
		codexStreamUsage: LaneObservation["usage"];
		nativeId?: string;
	},
	isCurrent: () => boolean,
) {
	// Samples contain only model and token counts. Read transcripts outside
	// the lease worker so a slow local read cannot delay a heartbeat.
	let readingSample = false;
	const sampleUsage = async () => {
		if (readingSample) return;
		readingSample = true;
		try {
			const { telemetry, claudeResultUsage, codexStreamUsage, nativeId } =
				read();
			let model = telemetry.model;
			let usage = telemetry.usage ?? claudeResultUsage;
			if (!usage && deps.usageSince === undefined) usage = codexStreamUsage;
			if (!usage) {
				const otlp = otlpServer?.snapshot();
				if (otlp?.usage) {
					const before = otlpBefore?.usage;
					usage = {
						input: otlp.usage.input - (before?.input ?? 0),
						output: otlp.usage.output - (before?.output ?? 0),
						cached: otlp.usage.cached - (before?.cached ?? 0),
						reasoning: otlp.usage.reasoning - (before?.reasoning ?? 0),
					};
					model = otlp.model ?? model;
				}
			}
			if (!usage && useTranscript && transcriptReader) {
				const path = findTranscript(nativeId ?? deps.sessionKey);
				if (path && existsSync(path)) {
					const { parseLaneTranscript } = await import("./lane-telemetry");
					const parsed = await parseLaneTranscript(
						path,
						transcriptReader.harness,
						deps.usageSince,
					);
					if (parsed.sessionKey === deps.sessionKey) {
						model = parsed.telemetry.model ?? model;
						usage = parsed.telemetry.usage;
					}
				}
			}
			if (isCurrent()) deps.onRunnerSample?.({ model, usage });
		} catch {
			// A transcript can be incomplete while its writer is still running.
		} finally {
			readingSample = false;
		}
	};
	return deps.onRunnerSample
		? setInterval(() => void sampleUsage(), 30_000)
		: undefined;
}
