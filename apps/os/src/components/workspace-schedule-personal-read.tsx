import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsWorkspaceSchedulePersonalRead } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	workspaceResourcesQueryOptions,
	workspaceSchedulesQueryOptions,
} from "@/lib/query-options/workspaces";

/**
 * The owner's own consent for a skill that reads their personal account:
 * one button grants read-only access with the tools the skill declares, and
 * Stop revokes it. Shown only to the Workspace's owner.
 */
export function WorkspaceSchedulePersonalRead({
	access,
	resourceId,
	workspaceId,
}: {
	access: OsWorkspaceSchedulePersonalRead;
	resourceId: string;
	workspaceId: string;
}) {
	const queryClient = useQueryClient();
	const [confirmingStop, setConfirmingStop] = useState(false);
	const refresh = () =>
		Promise.all([
			queryClient.invalidateQueries({
				queryKey: workspaceSchedulesQueryOptions(workspaceId).queryKey,
			}),
			queryClient.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			}),
			queryClient.invalidateQueries({
				queryKey: osQuery.personalResourceDelegations.list.key(),
			}),
		]);
	const allow = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.schedules.allowPersonalRead({
				workspaceId,
				resourceId,
			}),
		onSuccess: refresh,
	});
	const stop = useMutation({
		mutationFn: (id: string) =>
			osApi.personalResourceDelegations.revoke({ id }),
		onSuccess: async () => {
			await refresh();
			setConfirmingStop(false);
		},
	});
	const error = allow.error ?? (confirmingStop ? undefined : stop.error);
	if (access.grantId) {
		const grantId = access.grantId;
		return (
			<Text
				as="p"
				role="label"
				className="m-0 flex flex-wrap items-center gap-1"
				data-schedule-personal-read
			>
				{access.level === "organise"
					? `Reads and organises your ${access.providerName} (never sends or deletes)`
					: `Reads your ${access.providerName} (read-only)`}{" "}
				·{" "}
				<Button
					size="xs"
					variant="ghost"
					disabled={stop.isPending}
					onClick={() => {
						stop.reset();
						setConfirmingStop(true);
					}}
				>
					Stop
				</Button>
				<ConfirmDialog
					open={confirmingStop}
					onOpenChange={setConfirmingStop}
					title={`Stop reading your ${access.providerName}?`}
					description={`This skill loses read access to your ${access.providerName} until you allow it again.`}
					confirmLabel="Stop access"
					pendingLabel="Stopping…"
					retryLabel="Try again"
					destructive
					isPending={stop.isPending}
					error={stop.error}
					onConfirm={() => stop.mutate(grantId)}
				/>
				{error && (
					<span role="alert">
						<Text as="span" role="label" tone="error">
							{" "}
							{errorMessage(error, "Could not change read access. Try again.")}
						</Text>
					</span>
				)}
			</Text>
		);
	}
	if (allow.data?.status === "not_connected") {
		return (
			<Text as="p" role="label" className="m-0" data-schedule-personal-read>
				Connect your {access.providerName} first in{" "}
				<Link href="/account/connections">Connections</Link>, then come back
				here.
			</Text>
		);
	}
	return (
		<div className="grid justify-items-start gap-1" data-schedule-personal-read>
			<Button
				size="sm"
				variant="secondary"
				disabled={allow.isPending}
				onClick={() => allow.mutate()}
			>
				{access.providerId === "tedix-session-activity"
					? `Let the ${access.workerName ?? "scheduled"} tedi read my session activity (read-only)`
					: `Let this read my ${access.providerName} (read-only)`}
			</Button>
			{error && (
				<Text
					as="p"
					role="label"
					tone="error"
					className="m-0"
					aria-live="polite"
				>
					{errorMessage(error, "Could not change read access. Try again.")}
				</Text>
			)}
		</div>
	);
}
