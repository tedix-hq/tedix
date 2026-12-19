import { LinkBreak, Pause, Play } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	workspaceResourcesQueryOptions,
	workspaceSchedulesQueryOptions,
} from "@/lib/query-options/workspaces";

/**
 * Pause stops the skill's next scheduled run; Resume turns the same cadence
 * back on. It changes the skill's schedule, so only people who can edit
 * skills see it.
 */
export function PauseScheduleButton({
	skillId,
	name,
	paused,
	workspaceId,
}: {
	skillId: string;
	name: string;
	paused: boolean;
	workspaceId: string;
}) {
	const queryClient = useQueryClient();
	const toggle = useMutation({
		mutationFn: () =>
			paused
				? osApi.skills.resumeSchedule({ id: skillId })
				: osApi.skills.pauseSchedule({ id: skillId }),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: workspaceSchedulesQueryOptions(workspaceId).queryKey,
			}),
	});
	return (
		<>
			<Button
				size="xs"
				variant="ghost"
				icon={
					paused ? (
						<Play aria-hidden size={14} />
					) : (
						<Pause aria-hidden size={14} />
					)
				}
				aria-label={`${paused ? "Resume" : "Pause"} the schedule of ${name}`}
				disabled={toggle.isPending}
				onClick={() => toggle.mutate()}
			>
				{paused ? "Resume" : "Pause"}
			</Button>
			{toggle.isError && (
				<Text as="p" role="label" tone="error" className="m-0">
					{errorMessage(
						toggle.error,
						"Could not change that schedule. Try again.",
					)}
				</Text>
			)}
		</>
	);
}

/** Unlink one skill from the workspace; the skill and its schedule stay. */
export function UnlinkSkillButton({
	skillId,
	name,
	workspaceId,
}: {
	skillId: string;
	name: string;
	workspaceId: string;
}) {
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const unlink = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.schedules.unlink({ workspaceId, skillId }),
		onSettled: () => setConfirming(false),
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: workspaceSchedulesQueryOptions(workspaceId).queryKey,
				}),
				queryClient.invalidateQueries({
					queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
				}),
			]),
	});
	return (
		<>
			<Button
				size="xs"
				variant="ghost"
				icon={<LinkBreak aria-hidden size={14} />}
				aria-label={`Unlink ${name} from this workspace`}
				disabled={unlink.isPending}
				onClick={() => setConfirming(true)}
			>
				Unlink
			</Button>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Unlink ${name} from this workspace?`}
				description="The skill and its schedule stay, but they stop running for this workspace."
				confirmLabel="Unlink"
				pendingLabel="Unlinking…"
				destructive
				isPending={unlink.isPending}
				onConfirm={() => unlink.mutate()}
			/>
			{unlink.isError && (
				<Text as="p" role="label" tone="error" className="m-0">
					{errorMessage(
						unlink.error,
						"Could not unlink that skill. Try again.",
					)}
				</Text>
			)}
		</>
	);
}
