import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { useState } from "react";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/kumo/alert-dialog";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { runSensitiveDataLatchQueryOptions } from "@/lib/query-options/runs";

export function CancelStuckRun({ runId }: { runId: string }) {
	const queryClient = useQueryClient();
	const cancel = useMutation({
		mutationFn: () =>
			osApi.skills.runWorkflowCancel({
				runId,
				confirmDestructive: true,
				reason: "Stopped as stuck from the skill's run history in Tedix OS",
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillRuns() }),
	});
	return (
		<AlertDialog>
			<AlertDialogTrigger
				render={
					<Button variant="secondary" size="sm" disabled={cancel.isPending} />
				}
			>
				Stop run
			</AlertDialogTrigger>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>Stop this run?</AlertDialogTitle>
					<AlertDialogDescription>
						The run will be asked to stop and then shows as Canceled. That can
						take a moment.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					{/* The focus audit closes every alert dialog by its "Cancel". */}
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction
						variant="destructive"
						onClick={() => cancel.mutate()}
					>
						Stop run
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
			{cancel.isError ? (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(cancel.error, "Could not stop the run.")}
					</Text>
				</div>
			) : null}
		</AlertDialog>
	);
}

export function DeleteRunData({ run }: { run: SkillRunSummary }) {
	const queryClient = useQueryClient();
	const [reason, setReason] = useState("");
	const remove = useMutation({
		mutationFn: (text: string) =>
			osApi.skills.revokeSkillRun({
				runId: run.id,
				skillId: run.skillId,
				reason: text,
			}),
		onSuccess: () => setReason(""),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillRuns() }),
	});
	const trimmed = reason.trim();
	return (
		<AlertDialog>
			<AlertDialogTrigger
				render={
					<Button variant="secondary" size="sm" disabled={remove.isPending} />
				}
			>
				Delete run data
			</AlertDialogTrigger>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>Delete this run's data?</AlertDialogTitle>
					<AlertDialogDescription>
						This deletes the run's files and the memory facts it learned. The
						run stays in the history and shows as revoked. This cannot be
						undone.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<Textarea
					aria-label="Reason for deleting the run data"
					placeholder="Why is this data being deleted?"
					value={reason}
					onChange={(event) => setReason(event.target.value)}
				/>
				<AlertDialogFooter>
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction
						variant="destructive"
						disabled={!trimmed}
						onClick={() => remove.mutate(trimmed)}
					>
						Delete run data
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
			{remove.isError ? (
				<div role="alert">
					<Text role="label" tone="error">
						{orpcErrorCode(remove.error) === "CONFLICT"
							? "The run data was not deleted because the run is still active or changing. Wait for it to finish, then try again."
							: errorMessage(remove.error, "Could not delete the run data.")}
					</Text>
				</div>
			) : null}
		</AlertDialog>
	);
}

export function SensitiveDataLock({
	runId,
	canClear,
}: {
	runId: string;
	canClear: boolean;
}) {
	const queryClient = useQueryClient();
	const [reason, setReason] = useState("");
	const lock = useQuery(runSensitiveDataLatchQueryOptions(runId));
	const clear = useMutation({
		mutationFn: (text: string) =>
			osApi.skills.clearRunSensitiveDataLatch({
				runRef: { kind: "skill_run", id: runId },
				reason: text,
			}),
		onSuccess: () => setReason(""),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.runSensitiveDataLatch(),
			}),
	});
	const latch = lock.data?.latch;
	if (!latch) return null;
	const trimmed = reason.trim();
	return (
		<div className="mt-1 flex flex-col gap-1" data-sensitive-data-lock={runId}>
			<Badge variant="warning">Locked: read sensitive data</Badge>
			<Text role="label" tone="secondary">
				This run read data marked sensitive ({latch.source.toolId}), so it
				cannot send data outside the organization or be approved automatically.
			</Text>
			{canClear ? (
				<AlertDialog>
					<AlertDialogTrigger
						render={
							<Button
								variant="secondary"
								size="sm"
								disabled={clear.isPending}
							/>
						}
					>
						Clear lock
					</AlertDialogTrigger>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>
								Clear the sensitive-data lock?
							</AlertDialogTitle>
							<AlertDialogDescription>
								Confirm you reviewed what this run read. It will then be able to
								publish or share again. The reason is saved in the audit log.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<Textarea
							aria-label="Reason for clearing the lock"
							placeholder="What did you review, and why is it safe?"
							value={reason}
							onChange={(event) => setReason(event.target.value)}
						/>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction
								disabled={!trimmed}
								onClick={() => clear.mutate(trimmed)}
							>
								Clear lock
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			) : null}
			{clear.isError ? (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(clear.error, "Could not clear the lock.")}
					</Text>
				</div>
			) : null}
		</div>
	);
}
