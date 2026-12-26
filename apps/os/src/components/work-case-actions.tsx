import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { MoveEpicToProject } from "@/components/work-case-forms";
import {
	CASE_STAGES,
	WORK_STREAM_STAGE_LABELS,
} from "@/components/work-cases-pages";
import { osApi } from "@/lib/api";
import { orpcErrorCode } from "@/lib/orpc-error";
import { projectPortfolioQueryOptions } from "@/lib/query-options/projects";
import { MutationError } from "./work-operations-shared";

type CaseStage = (typeof CASE_STAGES)[number];

export function useWorkCaseActions(
	caseId: string,
	version: number | undefined,
	refresh: () => Promise<unknown>,
) {
	const expectedVersion = () => {
		if (version === undefined) throw new Error("Work group is not loaded");
		return version;
	};
	const refreshOnConflict = (error: unknown) => {
		// A stale version means someone else changed the epic: show the latest.
		if (orpcErrorCode(error) === "CONFLICT") void refresh();
	};
	const update = useMutation({
		mutationFn: (stage: CaseStage) =>
			osApi.workItems.updateCase({
				caseId,
				expectedVersion: expectedVersion(),
				stage,
			}),
		onSuccess: refresh,
	});
	const delivery = useMutation({
		mutationFn: (value: {
			targetResolutionAt: string | null;
			proofRef: string | null;
		}) =>
			osApi.workItems.updateCase({
				caseId,
				expectedVersion: expectedVersion(),
				...value,
			}),
		onSuccess: refresh,
	});
	const move = useMutation({
		mutationFn: (projectId: string) =>
			osApi.workItems.moveCase({
				caseId,
				projectId,
				expectedVersion: expectedVersion(),
			}),
		onSuccess: refresh,
		onError: refreshOnConflict,
	});
	const reopen = useMutation({
		mutationFn: () =>
			osApi.workItems.reopenCase({
				caseId,
				expectedVersion: expectedVersion(),
				stage: "investigating",
			}),
		onSuccess: refresh,
		onError: refreshOnConflict,
	});
	const [moveOpen, setMoveOpen] = useState(false);
	const portfolio = useQuery(projectPortfolioQueryOptions());
	const projectOptions = (portfolio.data?.data ?? [])
		.filter((row) => !row.project.archivedAt)
		.map((row) => ({ value: row.project.id, label: row.project.name }));
	return {
		update,
		delivery,
		reopen,
		move,
		moveOpen,
		setMoveOpen,
		projectOptions,
	};
}

type WorkCaseActions = ReturnType<typeof useWorkCaseActions>;

export function WorkCaseMoveDialog({
	currentProjectId,
	actions: { moveOpen, setMoveOpen, projectOptions, move },
}: {
	currentProjectId: string | null;
	actions: Pick<
		WorkCaseActions,
		"moveOpen" | "setMoveOpen" | "projectOptions" | "move"
	>;
}) {
	return (
		<MoveEpicToProject
			open={moveOpen}
			onOpenChange={setMoveOpen}
			currentProjectId={currentProjectId}
			projectOptions={projectOptions}
			isPending={move.isPending}
			error={move.error}
			onMove={(projectId, onDone) =>
				move.mutate(projectId, { onSuccess: onDone })
			}
		/>
	);
}

export function WorkCaseStage({
	stage: currentStage,
	canReopen,
	actions: { update, reopen },
}: {
	stage: CaseStage;
	canReopen: boolean;
	actions: Pick<WorkCaseActions, "update" | "reopen">;
}) {
	return (
		<>
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Stage</SectionTitle>
						<SectionDescription>
							Work Items keep their own status when a work group closes.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				{currentStage === "closed" ? (
					<div className="flex flex-wrap items-center gap-3">
						<Text tone="secondary">
							{canReopen
								? "This work group is closed."
								: "This work group is closed. Only an owner or admin can reopen it."}
						</Text>
						{canReopen ? (
							<Button
								size="sm"
								variant="outline"
								disabled={reopen.isPending}
								onClick={() => reopen.mutate()}
							>
								{reopen.isPending ? "Reopening…" : "Reopen"}
							</Button>
						) : null}
					</div>
				) : (
					<div className="flex flex-wrap gap-2">
						{CASE_STAGES.map((stage) => (
							<Button
								key={stage}
								size="sm"
								variant={stage === currentStage ? "secondary" : "outline"}
								aria-current={stage === currentStage ? "step" : undefined}
								// The current stage is a fact, not an unavailable choice.
								className={
									stage === currentStage
										? "disabled:bg-kumo-fill! disabled:text-kumo-strong! disabled:opacity-100!"
										: undefined
								}
								disabled={update.isPending || stage === currentStage}
								onClick={() => update.mutate(stage)}
							>
								{update.isPending && update.variables === stage
									? `Moving to ${WORK_STREAM_STAGE_LABELS[stage]}…`
									: WORK_STREAM_STAGE_LABELS[stage]}
							</Button>
						))}
					</div>
				)}
			</PageSection>
			<MutationError error={update.error} />
			<MutationError error={reopen.error} />
		</>
	);
}
