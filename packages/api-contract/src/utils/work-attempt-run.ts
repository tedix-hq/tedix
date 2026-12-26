import type {
	WorkAttemptRunCapabilities,
	WorkAttemptRunnerInfo,
} from "../schemas/work-attempt-steps";
import { isRecord } from "./is-record";

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Reads "Started <harness> <version> on <machine> with model <model>" word by word. */
function parseStartedStep(steps: readonly { kind: string; text: string }[]) {
	const started = steps.find((step) => step.kind === "started");
	if (!started) return null;
	const words = started.text.trim().split(/\s+/);
	const machineEnd = words.findIndex(
		(word, index) =>
			index > 4 && word === "with" && words[index + 1] === "model",
	);
	if (
		words[0] !== "Started" ||
		words[3] !== "on" ||
		machineEnd === -1 ||
		machineEnd + 2 >= words.length
	)
		return null;
	return {
		harness: words[1]!,
		harnessVersion: words[2]!,
		machine: words.slice(4, machineEnd).join(" "),
		model: words.slice(machineEnd + 2).join(" "),
	};
}

export function describeWorkAttemptRun(
	attempt: {
		executorType: string;
		externalSessionKey: string | null;
		metadata: unknown;
	},
	steps: readonly { kind: string; text: string }[],
): {
	runner: WorkAttemptRunnerInfo;
	capabilities: WorkAttemptRunCapabilities;
} {
	const metadata = isRecord(attempt.metadata) ? attempt.metadata : {};
	const routing = isRecord(metadata.routing) ? metadata.routing : {};
	const started = parseStartedStep(steps);
	const sessionPrefix =
		typeof attempt.externalSessionKey === "string" &&
		attempt.externalSessionKey.includes(":")
			? attempt.externalSessionKey.split(":")[0] || null
			: null;
	const harness =
		nonEmptyString(metadata.agentHarness) ??
		nonEmptyString(routing.executor) ??
		sessionPrefix ??
		started?.harness ??
		(attempt.executorType === "tedi" ? "tedi" : null);
	const runner: WorkAttemptRunnerInfo = {
		harness,
		harnessVersion:
			nonEmptyString(metadata.harnessVersion) ??
			started?.harnessVersion ??
			null,
		model: nonEmptyString(routing.model) ?? started?.model ?? null,
		modelProvider: nonEmptyString(routing.modelProvider) ?? null,
		machine: nonEmptyString(metadata.machineName) ?? started?.machine ?? null,
	};
	const isLane =
		metadata.lane === true ||
		nonEmptyString(routing.executor) !== null ||
		started !== null;

	let capabilities: WorkAttemptRunCapabilities;
	if (harness === "codex" || harness === "claude-code") {
		capabilities = {
			steps: "live",
			stepsNote: null,
			followUp: true,
			followUpNote: null,
			interrupt: true,
			interruptNote: null,
			stop: true,
			stopNote: null,
			...(attempt.executorType === "external_agent"
				? { repositoryInspection: true }
				: {}),
		};
	} else if (harness === "opencode") {
		capabilities = {
			steps: "live",
			stepsNote: null,
			followUp: true,
			followUpNote: null,
			interrupt: false,
			interruptNote: "OpenCode applies follow-ups after the current turn ends.",
			stop: true,
			stopNote: null,
		};
	} else if (harness === "devin") {
		capabilities = {
			steps: "live",
			stepsNote:
				"Devin reports tool calls live and assistant messages when each turn ends.",
			followUp: false,
			followUpNote: "Devin runs do not accept follow-ups.",
			interrupt: false,
			interruptNote: "Devin runs do not accept follow-ups.",
			stop: true,
			stopNote: null,
		};
	} else if (harness === "tedi") {
		capabilities = isLane
			? {
					steps: "live",
					stepsNote: null,
					followUp: true,
					followUpNote: null,
					interrupt: false,
					interruptNote:
						"A tedi turn runs durably; follow-ups start after the current turn finishes.",
					stop: true,
					stopNote: "Stopping ends local workspace access and cancels the run.",
				}
			: {
					steps: "none",
					stepsNote: "This runner does not report live steps.",
					followUp: false,
					followUpNote: "This runner does not accept follow-ups.",
					interrupt: false,
					interruptNote: "This runner does not accept follow-ups.",
					stop: false,
					stopNote: "This runner cannot be stopped from the task page.",
				};
	} else if (attempt.executorType === "external_agent") {
		capabilities = {
			steps: "none",
			stepsNote: "This runner does not report live steps yet.",
			followUp: true,
			followUpNote: null,
			interrupt: false,
			interruptNote:
				"This runner applies follow-ups after the current turn ends.",
			stop: true,
			stopNote: null,
		};
	} else {
		capabilities = {
			steps: "none",
			stepsNote: "This runner does not report live steps.",
			followUp: false,
			followUpNote: "This runner does not accept follow-ups.",
			interrupt: false,
			interruptNote: "This runner does not accept follow-ups.",
			stop: false,
			stopNote: "This runner cannot be stopped from the task page.",
		};
	}
	return { runner, capabilities };
}
