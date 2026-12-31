import type { ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";
import { SectionCollection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { WorkRepositoryReview } from "@/components/work-repository-review";
import {
	PROJECTION_FAILURE_FALLBACK,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { useOsFormattingPreferences } from "@/lib/format";
import { workPrincipalTooltip } from "@/lib/work-display";
import {
	attemptOutcomeLabel,
	WorkAttemptActivity,
	type WorkAttemptActivityFields,
} from "./work-item-attempts";
import type { PrincipalNames } from "./work-item-status";

type WorkAttemptLedgerRow = {
	id: string;
	runtimeState: string;
	outcome: string | null;
	executorType: string;
	executorId: string;
	attemptNumber: number;
} & WorkAttemptActivityFields;

/** Every run on this page of the ledger, with its ID under Technical details. */
export function WorkRunsLedger({
	workItemId,
	attempts,
	error,
	onRetry,
	retrying,
	controls,
	principalNames,
	repositoryWorkspaceId,
	focusAttemptId,
	focusFilePath,
}: {
	workItemId: string;
	attempts: WorkAttemptLedgerRow[];
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	controls?: ReactNode;
	principalNames?: PrincipalNames;
	repositoryWorkspaceId?: string;
	focusAttemptId?: string;
	focusFilePath?: string;
}) {
	useOsFormattingPreferences();
	return (
		<SectionCollection
			title={`All runs (${attempts.length})`}
			description="Who worked on this task and how each run ended."
			empty="No runs yet."
			footer={controls}
		>
			{error ? (
				<li>
					<WorkReadFailure
						fallback={PROJECTION_FAILURE_FALLBACK}
						title="Runs unavailable"
						error={error}
						onRetry={onRetry}
						retrying={retrying}
					/>
				</li>
			) : attempts.length ? (
				attempts.map((attempt) => (
					<li
						className="flex min-w-0 flex-wrap items-start justify-between gap-3"
						key={attempt.id}
						id={`attempt-${attempt.id}`}
					>
						<div className="grid min-w-0 flex-[1_1_12rem] gap-0.5">
							<Text>Run {attempt.attemptNumber}</Text>
							<Text role="label" tone="secondary">
								{workPrincipalTooltip(
									attempt.executorType,
									attempt.executorId,
									principalNames,
								)}
							</Text>
							<WorkAttemptActivity attempt={attempt} runId={attempt.id} />
						</div>
						<Badge variant="outline">{attemptOutcomeLabel(attempt)}</Badge>
						{attempt.metadata?.repository ? (
							<WorkRepositoryReview
								workItemId={workItemId}
								attempt={attempt}
								canvasWorkspaceId={repositoryWorkspaceId}
								initialOpen={Boolean(
									focusAttemptId === attempt.id && focusFilePath,
								)}
								initialFilePath={
									focusAttemptId === attempt.id ? focusFilePath : undefined
								}
							/>
						) : null}
					</li>
				))
			) : undefined}
		</SectionCollection>
	);
}
