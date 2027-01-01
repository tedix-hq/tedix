import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AwayCoverState } from "@tedix/api-contract/schemas/user-settings";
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
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osTimeZone } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { coverFrom, coverLastInstant, coverThrough } from "@/lib/request-cover";

type Away = NonNullable<AwayCoverState["away"]>;

/** Set yourself away and name the teammate who answers what they may. */
export function AwayCoverSection() {
	const client = useQueryClient();
	const [editing, setEditing] = useState(false);
	const query = useQuery(
		osQuery.userSettings.getAwayCover.queryOptions({ input: {} }),
	);
	const save = useMutation({
		mutationFn: (
			away: { from: string; until: string; coverUserId: string } | null,
		) => osApi.userSettings.setAwayCover({ away }),
		onSuccess: async (state) => {
			client.setQueryData(
				osQuery.userSettings.getAwayCover.queryKey({ input: {} }),
				state,
			);
			await client.invalidateQueries({
				queryKey: osQuery.workInteractions.key(),
			});
			setEditing(false);
		},
	});
	const away = query.data?.away ?? null;
	const started = away ? Date.parse(away.from) <= Date.now() : false;
	return (
		<PageSection aria-labelledby="away-cover-title" data-away-cover>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="away-cover-title">Away and cover</SectionTitle>
					<SectionDescription>
						While you are away, a teammate can answer your questions and task
						reviews. Nobody gets new access, and the cover ends by itself.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{query.isError ? (
				<LoadError
					title="Could not read your cover"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : query.data ? (
				<div className="grid min-w-0 gap-2">
					<Text as="p" className="m-0 break-words">
						{away
							? `${away.cover.name} covers for you ${started ? "now" : `from ${coverFrom(away.from)}`}, through ${coverThrough(away.until)}.`
							: "Nobody covers for you."}
					</Text>
					{away && !away.cover.canAnswer ? (
						<Alert variant="warning">
							<AlertDescription>
								{away.cover.name} is not an owner or admin, so your requests
								stay with you.
							</AlertDescription>
						</Alert>
					) : null}
					{query.data.covering.map((person) => (
						<Text
							as="p"
							tone="secondary"
							className="m-0 break-words"
							key={person.userId}
						>
							You cover for {person.name} through {coverThrough(person.until)}.
							{person.canAnswer
								? " Their requests are in Needs you."
								: " Only an owner or admin can see and answer their requests, so they stay with that person."}
						</Text>
					))}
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
							{away ? "Change cover" : "Name a cover"}
						</Button>
						{away ? (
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
					{save.isError && !editing ? (
						<Text as="p" tone="warning" className="m-0">
							{errorMessage(save.error, "The cover could not be changed.")}
						</Text>
					) : null}
					{editing ? (
						<AwayDialog
							teammates={query.data.teammates}
							current={away}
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
			) : (
				<p role="status" className="text-kumo-subtle">
					Loading…
				</p>
			)}
		</PageSection>
	);
}

function AwayDialog({
	teammates,
	current,
	saving,
	error,
	onClose,
	onSave,
}: {
	teammates: AwayCoverState["teammates"];
	current: Away | null;
	saving: boolean;
	error: string | null;
	onClose: () => void;
	onSave: (away: { from: string; until: string; coverUserId: string }) => void;
}) {
	const timeZone =
		osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const [today] = useState(() => dayIn(timeZone, new Date()));
	const [userId, setUserId] = useState(current?.cover.userId ?? null);
	const [first, setFirst] = useState(
		current ? dayIn(timeZone, new Date(current.from)) : today,
	);
	const [last, setLast] = useState(
		current
			? dayIn(timeZone, new Date(coverLastInstant(current.until)))
			: moveDay(today, 7),
	);
	const people = Object.fromEntries(
		teammates.map((person) => [
			person.userId,
			person.canAnswer ? person.name : `${person.name} (cannot answer)`,
		]),
	);
	const ready =
		!!userId && userId in people && !!first && last >= first && last >= today;
	const midnight = (day: string) =>
		new Date(atLocalClock(`${day}T00:00`, timeZone)).toISOString();
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !saving) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Cover for me</DialogTitle>
					<DialogDescription>
						An owner or admin can answer for you, in their own name. Approvals,
						sign-ins, consent, money, outside messages, legal matters and
						deleting data stay with you.
					</DialogDescription>
				</DialogHeader>
				<KumoSelect
					label="Teammate"
					placeholder="Choose a teammate"
					disabled={saving}
					items={people}
					value={userId}
					onValueChange={(value) => setUserId(value ? String(value) : null)}
				/>
				<Input
					label="First day away"
					type="date"
					value={first}
					disabled={saving}
					onChange={(event) => setFirst(event.target.value)}
				/>
				<Input
					label="Last day of cover"
					type="date"
					min={first > today ? first : today}
					value={last}
					disabled={saving}
					onChange={(event) => setLast(event.target.value)}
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
									from: midnight(first),
									until: midnight(moveDay(last, 1)),
									coverUserId: userId,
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
