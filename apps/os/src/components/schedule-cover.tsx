import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillScheduleRecipients } from "@tedix/api-contract/schemas/skill-run-schemas";
import { atLocalClock } from "@tedix/api-contract/utils/chat-schedule-time";
import { dayIn, moveDay } from "@tedix/api-contract/utils/task-repeat";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { membersListQueryOptions } from "@/lib/query-options/admin";
import { formatDateTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** The last day of a cover, which ends at the following midnight. */
export function coverLastDay(until: string, timeZone: string): string {
	return formatDateTime(Date.parse(until) - 1, {
		timeZone,
		day: "numeric",
		month: "long",
		year: "numeric",
	});
}

/** Who hears of failures, and what a cover cannot do. */
export function ScheduleCover({
	skillId,
	recipients,
	timeZone,
	now,
	canManage,
}: {
	skillId: string;
	recipients: SkillScheduleRecipients;
	timeZone: string;
	now: number;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState(false);
	const save = useMutation({
		mutationFn: (cover: { userId: string; until: string } | null) =>
			osApi.skills.setScheduleCover({ id: skillId, cover }),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
				queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.schedules.key(),
				}),
			]);
			setEditing(false);
		},
	});
	const { usual } = recipients;
	const cover =
		recipients.cover && Date.parse(recipients.cover.until) > now
			? recipients.cover
			: null;
	const owner = usual?.name ?? "the usual person";
	return (
		<div className="grid min-w-0 gap-1" data-schedule-cover>
			<Text as="p" role="label" className="m-0">
				{cover
					? `If a run fails, ${cover.name} is told, through ${coverLastDay(cover.until, timeZone)}. After that ${owner} is told again.`
					: usual
						? `If a run fails, ${usual.name} is told.`
						: "Nobody is set to hear when a run fails."}
			</Text>
			{cover ? (
				<Text as="p" role="label" tone="secondary" className="m-0">
					Still needs {owner}: anything already waiting in their inbox, and
					reconnecting or renewing access to their own accounts. Approvals and
					questions go to the same people as before.
				</Text>
			) : null}
			{canManage ? (
				<span className="flex flex-wrap gap-2">
					<Button
						size="sm"
						variant="outline"
						disabled={save.isPending}
						onClick={() => {
							save.reset();
							setEditing(true);
						}}
					>
						{cover ? "Change cover" : "Name a cover"}
					</Button>
					{cover ? (
						<Button
							size="sm"
							variant="outline"
							disabled={save.isPending}
							onClick={() => save.mutate(null)}
						>
							End cover now
						</Button>
					) : null}
				</span>
			) : null}
			{save.isError && !editing ? (
				<Text as="p" role="label" tone="warning" className="m-0">
					{errorMessage(save.error, "The cover could not be changed.")}
				</Text>
			) : null}
			{editing ? (
				<CoverDialog
					usualUserId={usual?.userId}
					current={cover}
					timeZone={timeZone}
					now={now}
					saving={save.isPending}
					error={
						save.isError
							? errorMessage(save.error, "The cover could not be saved.")
							: null
					}
					onClose={() => setEditing(false)}
					onSave={save.mutate}
				/>
			) : null}
		</div>
	);
}

function CoverDialog({
	usualUserId,
	current,
	timeZone,
	now,
	saving,
	error,
	onClose,
	onSave,
}: {
	usualUserId: string | undefined;
	current: SkillScheduleRecipients["cover"];
	timeZone: string;
	now: number;
	saving: boolean;
	error: string | null;
	onClose: () => void;
	onSave: (cover: { userId: string; until: string }) => void;
}) {
	const organizationId = useOsOperationalContext().data?.organization.id;
	const members = useQuery({
		...membersListQueryOptions({
			organizationId: organizationId ?? "",
			status: "active",
			limit: 100,
		}),
		enabled: !!organizationId,
	});
	const [userId, setUserId] = useState(current?.userId ?? null);
	const today = dayIn(timeZone, new Date(now));
	const [day, setDay] = useState(
		current
			? dayIn(timeZone, new Date(Date.parse(current.until) - 1))
			: moveDay(today, 7),
	);
	const people = Object.fromEntries(
		(members.data?.data ?? []).flatMap((member) =>
			member.userId && member.userId !== usualUserId
				? [[member.userId, member.name || member.email]]
				: [],
		),
	);
	const ready = !!userId && userId in people && day >= today;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !saving) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Cover this schedule</DialogTitle>
					<DialogDescription>
						This person is told if a run fails. The tedi, the times and personal
						accounts stay as they are, and the cover ends by itself.
					</DialogDescription>
				</DialogHeader>
				{members.isError ? (
					<LoadError
						title="Could not read your team"
						error={members.error}
						onRetry={() => void members.refetch()}
						retrying={members.isFetching}
					/>
				) : (
					<KumoSelect
						label="Teammate"
						placeholder="Choose a teammate"
						loading={members.isPending}
						disabled={saving}
						items={people}
						value={userId}
						onValueChange={(value) => setUserId(value ? String(value) : null)}
					/>
				)}
				<Input
					label="Last day of cover"
					type="date"
					min={today}
					value={day}
					disabled={saving}
					onChange={(event) => setDay(event.target.value)}
				/>
				{error !== null ? (
					<Alert variant="warning">
						<AlertDescription>{error}</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					<Button variant="secondary" disabled={saving} onClick={onClose}>
						Cancel
					</Button>
					<Button
						disabled={!ready || saving}
						onClick={() => {
							if (ready)
								onSave({
									userId,
									until: new Date(
										atLocalClock(`${moveDay(day, 1)}T00:00`, timeZone),
									).toISOString(),
								});
						}}
					>
						Save cover
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
