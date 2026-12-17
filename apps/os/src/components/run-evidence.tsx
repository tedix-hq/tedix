import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import type { WorkRunAttempt } from "@/components/work-item-run";
import { WorkstationInspectionPanel } from "@/components/workstation-inspection-panel";
import { WorkstationPreviewPanel } from "@/components/workstation-preview-panel";

export function RunEvidence({
	workItemId,
	run,
	attempt,
	followUpOnly,
	readOnly,
	focusAttemptId,
	focusFilePath,
	onReference,
}: {
	workItemId?: string;
	run: ListWorkAttemptStepsResult;
	attempt?: WorkRunAttempt;
	followUpOnly: boolean;
	readOnly: boolean;
	focusAttemptId?: string;
	focusFilePath?: string;
	onReference?: (reference: string) => void;
}) {
	const isFocusedLiveAttempt = Boolean(
		focusAttemptId && run.live && run.attemptId === focusAttemptId,
	);
	return (
		<>
			{!followUpOnly &&
			workItemId &&
			run.live &&
			!readOnly &&
			(attempt?.executorType === "tedi" ||
				(attempt?.executorType === "external_agent" &&
					run.capabilities?.repositoryInspection === true)) &&
			attempt.id === run.attemptId ? (
				<WorkstationInspectionPanel
					workItemId={workItemId}
					attemptId={attempt.id}
					initialOpen={Boolean(isFocusedLiveAttempt && focusFilePath)}
					initialFilePath={isFocusedLiveAttempt ? focusFilePath : undefined}
					onReference={onReference}
				/>
			) : null}
			{!followUpOnly &&
			workItemId &&
			run.live &&
			!readOnly &&
			attempt?.executorType === "tedi" &&
			attempt.id === run.attemptId ? (
				<WorkstationPreviewPanel
					workItemId={workItemId}
					attemptId={attempt.id}
				/>
			) : null}
		</>
	);
}
