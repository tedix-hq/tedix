import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
import { Collection } from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { Field } from "@/components/triage-table";
import {
	EXIT_LABELS,
	NO_PROJECT,
	SNOOZE_DAYS,
	snoozeUntil,
	type TriageExit,
	type TriageItem,
} from "@/components/triage-options";
import { osApi } from "@/lib/api";
import { focusWhenDropped } from "@/lib/focus-when-dropped";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { plainWorkText } from "@/lib/work-detail";
import { OS_COPY } from "@/shared/os-copy";

export function TriageDialog({
	exit,
	item,
	projectNames = new Map(),
	viewerId,
	onClose,
}: {
	exit: TriageExit;
	item: TriageItem;
	/** Needed to accept: the projects to choose from and who accepts. */
	projectNames?: ReadonlyMap<string, string>;
	viewerId?: string;
	onClose: () => void;
}) {
	const client = useQueryClient();
	const [projectId, setProjectId] = useState(item.projectId ?? NO_PROJECT);
	const [doneWhen, setDoneWhen] = useState(
		item.acceptanceContract?.doneLooksLike ?? "",
	);
	const [reason, setReason] = useState("");
	const [search, setSearch] = useState("");
	const [originalId, setOriginalId] = useState("");
	const [days, setDays] = useState<keyof typeof SNOOZE_DAYS>("7");
	const needle = search.trim();
	const matches = useQuery({
		...osQuery.workItems.list.queryOptions({
			input: { titleContains: needle, limit: 10, offset: 0 },
		}),
		enabled: exit === "duplicate" && needle.length >= 3,
	});
	const originals = (matches.data?.data ?? []).filter(
		(match) => match.id !== item.id && match.disposition !== "cancelled",
	);
	const ownerMissing = !item.accountableOwnerId;
	// With no project chosen, the server files the Work in the Inbox area.
	const noProject = projectId === NO_PROJECT;
	const ready =
		exit === "accept"
			? Boolean(projectId && doneWhen.trim() && (!ownerMissing || viewerId))
			: exit === "duplicate"
				? Boolean(originalId)
				: true;
	const decide = useMutation({
		mutationFn: async () => {
			if (exit === "decline")
				return osApi.workItems.decline({
					id: item.id,
					reason: reason.trim() || "No reason given.",
				});
			if (exit === "duplicate")
				return osApi.workItems.markDuplicate({
					id: item.id,
					duplicateOfWorkItemId: originalId,
				});
			if (exit === "snooze")
				return osApi.workItems.snooze({
					id: item.id,
					until: snoozeUntil(Number(days)),
				});
			// File the proposal first only when a project was selected.
			if (!noProject && (projectId !== item.projectId || ownerMissing))
				await osApi.workItems.updateSpecification({
					id: item.id,
					expectedWorkItemVersion: item.version,
					...(projectId !== item.projectId ? { projectId } : {}),
					...(ownerMissing && viewerId
						? {
								accountableOwnerType: "user" as const,
								accountableOwnerId: viewerId,
							}
						: {}),
				});
			return osApi.workItems.accept({
				id: item.id,
				acceptanceContract: { version: 1, doneLooksLike: doneWhen.trim() },
			});
		},
		// A half-done accept (filed, not yet accepted) must show its new state.
		onSettled: async (_result, error) => {
			await client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			});
			// The row or buttons this was opened from leave with the proposal.
			if (!error) focusWhenDropped();
		},
		onSuccess: onClose,
	});
	const title = plainWorkText(item.title);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !decide.isPending) onClose();
			}}
		>
			<DialogContent>
				<form
					className="grid min-w-0 gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (ready) decide.mutate();
					}}
				>
					<DialogHeader>
						<DialogTitle>
							{EXIT_LABELS[exit]}: {title}
						</DialogTitle>
						<DialogDescription>
							{exit === "accept"
								? "Say what done looks like and who owns the work. Pick a project, or leave it as No project and it goes to your Inbox."
								: exit === "decline"
									? "Declining cancels this task. You can’t reopen it here. The person who proposed it can see your reason."
									: exit === "duplicate"
										? "Tedix links this proposal to the task that already covers it and cancels the proposal."
										: "A snoozed proposal leaves these lists and comes back on its own."}
						</DialogDescription>
					</DialogHeader>
					{exit === "accept" ? (
						<>
							<Field label={OS_COPY.work.project}>
								{(id) => (
									<Select
										value={projectId}
										items={{
											...Object.fromEntries(projectNames),
											...(!item.projectId
												? { [NO_PROJECT]: "No project (Inbox)" }
												: {}),
										}}
										onValueChange={(next) => setProjectId(next ?? "")}
									>
										<SelectTrigger id={id} className="w-full">
											<SelectValue placeholder="Choose a project" />
										</SelectTrigger>
										<SelectContent>
											{!item.projectId ? (
												<SelectItem value={NO_PROJECT}>
													No project (Inbox)
												</SelectItem>
											) : null}
											{[...projectNames].map(([value, name]) => (
												<SelectItem key={value} value={value}>
													{name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								)}
							</Field>
							<Field label="Done when">
								{(id) => (
									<Textarea
										id={id}
										value={doneWhen}
										maxLength={2000}
										placeholder="What will be true when this is finished?"
										onChange={(event) => setDoneWhen(event.target.value)}
									/>
								)}
							</Field>
							{ownerMissing ? (
								<Text tone="secondary">
									Nobody owns this yet. Accepting makes you the accountable
									owner; you can hand it to someone else afterwards.
								</Text>
							) : null}
						</>
					) : null}
					{exit === "decline" ? (
						<Field label="Reason (optional)">
							{(id) => (
								<Textarea
									id={id}
									value={reason}
									maxLength={2000}
									placeholder="Why will this not be done?"
									onChange={(event) => setReason(event.target.value)}
								/>
							)}
						</Field>
					) : null}
					{exit === "duplicate" ? (
						<>
							<Field label="Find the task that already covers this">
								{(id) => (
									<Input
										id={id}
										value={search}
										maxLength={200}
										placeholder="Type part of its title"
										onChange={(event) => {
											setSearch(event.target.value);
											setOriginalId("");
										}}
									/>
								)}
							</Field>
							{needle.length >= 3 && matches.isSuccess && !originals.length ? (
								<Text tone="secondary">No other task matches.</Text>
							) : null}
							{matches.isError ? (
								<Text tone="error">
									{errorMessage(matches.error, "The search failed.")}
								</Text>
							) : null}
							{/* A retry without cached results returns the query to pending. */}
							{matches.isError ||
							(matches.isPending && matches.errorUpdatedAt > 0) ? (
								<Button
									type="button"
									variant="secondary"
									size="sm"
									disabled={matches.isFetching}
									onClick={() => void matches.refetch()}
								>
									Try again
								</Button>
							) : null}
							{originals.length ? (
								<Collection appearance="inline" aria-label="Matching work">
									{originals.map((match) => (
										<li key={match.id} className="min-w-0">
											<Button
												type="button"
												variant={
													match.id === originalId ? "secondary" : "ghost"
												}
												aria-pressed={match.id === originalId}
												className="h-auto min-h-9 w-full justify-start whitespace-normal text-left"
												onClick={() => setOriginalId(match.id)}
											>
												<span className="line-clamp-2 wrap-anywhere">
													{plainWorkText(match.title)} ·{" "}
													{OS_COPY.work.dispositions[match.disposition]}
												</span>
											</Button>
										</li>
									))}
								</Collection>
							) : null}
						</>
					) : null}
					{exit === "snooze" ? (
						<Field label="Bring it back">
							{(id) => (
								<Select
									value={days}
									items={SNOOZE_DAYS}
									onValueChange={(next) => {
										if (next && Object.hasOwn(SNOOZE_DAYS, next))
											setDays(next as keyof typeof SNOOZE_DAYS);
									}}
								>
									<SelectTrigger id={id} className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{Object.entries(SNOOZE_DAYS).map(([value, label]) => (
											<SelectItem key={value} value={value}>
												{label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							)}
						</Field>
					) : null}
					{decide.isError ? (
						<div role="alert">
							<Text tone="error">
								{errorMessage(decide.error, "That did not work. Try again.")}
							</Text>
						</div>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={decide.isPending}
							onClick={onClose}
						>
							Keep it
						</Button>
						<Button
							type="submit"
							disabled={!ready || decide.isPending}
							loading={decide.isPending}
						>
							{EXIT_LABELS[exit]}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
