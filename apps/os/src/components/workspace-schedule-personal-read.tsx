import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CONNECTION_ACCESS_LIST_NAMES } from "@tedix/api-contract/schemas/connection-credentials";
import type { OsWorkspaceSchedulePersonalRead } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { lapsedAccessCopy } from "@/lib/workspace-schedules";
import {
	workspaceResourcesQueryOptions,
	workspaceSchedulesQueryOptions,
} from "@/lib/query-options/workspaces";

/**
 * The owner's own consent for a skill that reads their personal account:
 * one button grants read-only access with the tools the skill declares, and
 * Stop revokes it. When the account changed after that, it says so and one
 * button gives the access again. Shown only to the Workspace's owner.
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
		mutationFn: (choice: { renewGrantId?: string; providerId?: string } = {}) =>
			osApi.osWorkspaces.schedules.allowPersonalRead({
				workspaceId,
				resourceId,
				...choice,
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
	const stopButton = (grantId: string, consequence: string) => (
		<>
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
				description={consequence}
				confirmLabel="Stop access"
				pendingLabel="Stopping…"
				retryLabel="Try again"
				destructive
				isPending={stop.isPending}
				error={stop.error}
				onConfirm={() => stop.mutate(grantId)}
			/>
		</>
	);
	if (access.grantId) {
		const blockedBy = access.blockedBy ?? [];
		const granted = (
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
				{stopButton(
					access.grantId,
					`This skill loses read access to your ${access.providerName} until you allow it again.`,
				)}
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
		if (blockedBy.length === 0) return granted;
		return (
			<div className="grid justify-items-start gap-1">
				{granted}
				<Text as="p" role="label" tone="error" className="m-0">
					Your {access.providerName} settings still block this skill. Allow it
					under{" "}
					{blockedBy
						.map((list) => `“${CONNECTION_ACCESS_LIST_NAMES[list]}”`)
						.join(" and ")}{" "}
					in <Link href="/account/connections">Connections</Link>.
				</Text>
			</div>
		);
	}
	if (access.lapsed) {
		const { grantId, reason } = access.lapsed;
		const copy = lapsedAccessCopy(access, access.lapsed);
		return (
			<div
				className="grid justify-items-start gap-1"
				data-schedule-personal-read="lapsed"
			>
				<Text as="p" role="label" tone="error" className="m-0">
					{copy.problem}
				</Text>
				<div className="flex flex-wrap items-center gap-1">
					{copy.action ? (
						<Button
							size="sm"
							variant="secondary"
							disabled={allow.isPending}
							onClick={() =>
								allow.mutate(
									reason === "reconnected"
										? { renewGrantId: grantId }
										: { providerId: access.providerId },
								)
							}
						>
							{copy.action}
						</Button>
					) : (
						<Link href="/account/connections">Open Connections</Link>
					)}
					{stopButton(
						grantId,
						`This skill stays without access to your ${access.providerName} until you allow it again.`,
					)}
				</div>
				{(error || allow.data?.status === "not_connected") && (
					<Text
						as="p"
						role="label"
						tone="error"
						className="m-0"
						aria-live="polite"
					>
						{error
							? errorMessage(error, "Could not change read access. Try again.")
							: `Your ${access.providerName} is not connected. Connect it in Connections, then come back here.`}
					</Text>
				)}
			</div>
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
				onClick={() => allow.mutate({})}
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
