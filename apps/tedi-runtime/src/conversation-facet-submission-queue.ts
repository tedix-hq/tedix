import type { PendingFacetSubmission } from "./conversation-facet-configuration";
import type {
	ConversationFacetState,
	ConversationFacetTurnResult,
} from "./conversation-facet-state";
import type { PiAgent } from "./pi-agent";
import type { RunSteering } from "./run-steering";

type SubmissionHost = PiAgent<Cloudflare.Env, ConversationFacetState>;

export const PENDING_SUBMISSION_KEY = "pi-facet-pending-submission";

export interface CompletedFacetSubmission {
	priorTurnCount: number;
	result: ConversationFacetTurnResult;
}

export function submissionResultKey(submissionId: string): string {
	return `facet-submission-result:${submissionId}`;
}

export function readPendingSubmission(storage: DurableObjectStorage) {
	return storage.get<PendingFacetSubmission>(PENDING_SUBMISSION_KEY);
}

export function readCompletedSubmission(
	storage: DurableObjectStorage,
	submissionId: string,
) {
	return storage.get<CompletedFacetSubmission>(
		submissionResultKey(submissionId),
	);
}

export async function runningTurnOperation(
	host: Pick<SubmissionHost, "nativePiSession" | "piHarness">,
	submissionId: string,
) {
	const session = await host.nativePiSession();
	return (await host.piHarness.pending({ session: session.id })).find(
		(item) =>
			item.status === "running" &&
			(item.operationId === submissionId ||
				item.operationId === `${submissionId}:final-report` ||
				item.operationId.startsWith(`${submissionId}:steer:`)),
	)?.operationId;
}

export async function waitForSteeredSubmission(
	host: Pick<SubmissionHost, "waitForSubmission">,
	runSteering: Pick<RunSteering, "latestPlacedOperation">,
	runId: string,
	submissionId: string,
	previousSteering?: string,
) {
	let result = await host.waitForSubmission(submissionId);
	// If the model finished without tools, Pi places the queued input
	// after its answer. Keep waiting for that input under this chat turn.
	while (result.status === "completed") {
		const next = await runSteering.latestPlacedOperation(runId);
		if (!next || next === previousSteering || next === result.submissionId)
			break;
		result = await host.waitForSubmission(next);
	}
	return result;
}
