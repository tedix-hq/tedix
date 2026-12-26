import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";

type RunNowInput = {
	skillId: string;
	tediId: string;
	params: Record<string, unknown>;
	idempotencyKey: string;
	confirmDestructive: boolean;
	expectedSkillRevision?: number;
};

export function RunScheduledSkillButton({
	skillId,
	disabled,
}: {
	skillId: string;
	disabled: boolean;
}) {
	const queryClient = useQueryClient();
	const [runToConfirm, setRunToConfirm] = useState<RunNowInput | null>(null);
	const runNow = useMutation({
		mutationFn: (input: RunNowInput) =>
			osApi.skills.runWorkflow({
				...input,
				reason: "Operator run-now from Schedules",
			}),
		onError: (error, input) => {
			if (
				!input.confirmDestructive &&
				orpcErrorCode(error) === "PRECONDITION_FAILED" &&
				isRecord(error) &&
				isRecord(error.data) &&
				typeof error.data.skillRevision === "number"
			) {
				setRunToConfirm({
					...input,
					expectedSkillRevision: error.data.skillRevision,
				});
			}
		},
		onSuccess: () => setRunToConfirm(null),
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.skillRuns() }),
				queryClient.invalidateQueries({
					queryKey: osQuery.workflows.listDefinitionHealth.key(),
				}),
			]),
	});

	const prepare = useMutation({
		mutationFn: async () => {
			const { schedules } = await osApi.skills.listWorkflowSchedules({
				skillId,
				limit: 1,
			});
			const schedule = schedules.find((row) => row.skillId === skillId);
			if (!schedule) throw new Error("This skill no longer has a schedule.");
			return {
				skillId,
				tediId: schedule.tediId,
				params: schedule.params,
				idempotencyKey: crypto.randomUUID(),
				confirmDestructive: false,
			};
		},
		onSuccess: (input) => runNow.mutate(input),
	});
	return (
		<>
			<Button
				variant="secondary"
				disabled={
					disabled ||
					prepare.isPending ||
					runNow.isPending ||
					runToConfirm !== null
				}
				onClick={() => {
					runNow.reset();
					prepare.mutate();
				}}
			>
				Run now
			</Button>
			{prepare.isError ? (
				<p className="m-0 text-kumo-danger type-tedix-body" role="alert">
					{errorMessage(prepare.error, "Could not read the skill schedule.")}
				</p>
			) : null}
			{runNow.isError && runToConfirm === null && (
				<p className="m-0 text-kumo-danger type-tedix-body" role="alert">
					{errorMessage(runNow.error, "The run could not be started.")}
				</p>
			)}
			{runNow.isSuccess && (
				<p className="m-0 text-kumo-subtle type-tedix-body" role="status">
					{runNow.data.deduplicated
						? "This run is already going; nothing new started. "
						: "Run started. "}
					<Link href={`/work/runs/${runNow.data.runId}`}>Open the run</Link>
				</p>
			)}
			<ConfirmDialog
				open={runToConfirm !== null}
				onOpenChange={(open) => {
					if (!open) {
						setRunToConfirm(null);
						runNow.reset();
					}
				}}
				title="Run this skill now?"
				description="This skill can make changes you may not be able to undo."
				confirmLabel="Run skill"
				pendingLabel="Starting…"
				isPending={runNow.isPending}
				error={runNow.variables?.confirmDestructive ? runNow.error : undefined}
				destructive
				onConfirm={() => {
					if (runToConfirm) {
						runNow.mutate({ ...runToConfirm, confirmDestructive: true });
					}
				}}
			/>
		</>
	);
}
