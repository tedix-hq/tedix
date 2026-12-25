import { CliReadError } from "./hooks/cli-json-read";
import type { writeLaneExternalAgentCredential } from "./external-agent-credentials";
import type {
	createLaneInspectionReporter,
	createLaneStepSender,
} from "./lane-heartbeat";
import type {
	LeaseEvent,
	LeaseReceipt,
	LeaseState,
	LeaseUpdate,
} from "./lane-leases";
import { RunStepsUnavailableError } from "./lane-steps";

export type SendSteps = ReturnType<typeof createLaneStepSender>;
export type ReportInspection = ReturnType<typeof createLaneInspectionReporter>;
export type RunCallHandlers = {
	sendSteps: SendSteps;
	reportInspection: ReportInspection;
	writeLaneCredential: (
		input: Omit<
			Parameters<typeof writeLaneExternalAgentCredential>[0],
			"fetch"
		> &
			Pick<RunIdentity, "itemId" | "attemptId">,
	) => ReturnType<typeof writeLaneExternalAgentCredential>;
};
export type RunIdentity = Pick<
	LeaseReceipt,
	"itemId" | "attemptId" | "session" | "executorKey"
>;
export type RunCall =
	| {
			kind: "credential";
			receipt: RunIdentity;
			workspace: string;
			organization?: string;
			storeDir: string;
	  }
	| {
			kind: "steps";
			receipt: RunIdentity;
			steps: Parameters<SendSteps>[1];
			appliedMessageIds: string[];
	  }
	| {
			kind: "inspection";
			receipt: RunIdentity;
			input: Parameters<ReportInspection>[1];
	  };
type CallError = {
	message: string;
	code?: string;
	status?: number;
	unavailable?: boolean;
};
export type RunReply = { value?: unknown; error?: CallError };

export type WatchCommand =
	| { id: number; watch: LeaseState }
	| { id: number; update: LeaseUpdate }
	| { id: number; stop: true; rejected?: boolean }
	| { call: number; run: RunCall };

export type WorkerMessage =
	| { ready: true }
	| { id: number; event: LeaseEvent }
	| ({ call: number } & RunReply);

export function callError(error: unknown): CallError {
	if (!(error instanceof Error)) return { message: String(error) };
	return {
		message: error.message,
		...("code" in error && typeof error.code === "string"
			? { code: error.code }
			: {}),
		...("status" in error && typeof error.status === "number"
			? { status: error.status }
			: {}),
		...(error instanceof RunStepsUnavailableError ? { unavailable: true } : {}),
	};
}

export function callFailure(error: CallError): Error {
	if (error.unavailable) return new RunStepsUnavailableError(error.message);
	return new CliReadError(error.message, error.code, error.status);
}
