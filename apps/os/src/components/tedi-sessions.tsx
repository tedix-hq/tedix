import { PushPin } from "@phosphor-icons/react";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { CopyableId } from "@/components/kumo/page-shell";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { useCanManageTedis } from "@/lib/tedi-permissions";

const AGE_OPTIONS = [
	{ value: "7", label: "7 days" },
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
] as const;

function sessionCount(count: number) {
	return `${count} ${count === 1 ? "session" : "sessions"}`;
}

function SessionPin({
	tediId,
	sessionKey,
	label,
	pinned,
	editing,
}: {
	tediId: string;
	sessionKey: string;
	label: string;
	pinned: boolean;
	editing: boolean;
}) {
	const queryClient = useQueryClient();
	const updatePin = useMutation({
		mutationFn: (nextPinned: boolean) =>
			osApi.tedis.updateSessionState({
				tediId,
				sessionKey,
				pinned: nextPinned,
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
	});
	const action = pinned ? "Unpin" : "Pin";

	return (
		<>
			{!editing && (
				<Button
					variant="outline"
					size="sm"
					aria-label={`${action} session ${label}`}
					loading={updatePin.isPending}
					onClick={() => updatePin.mutate(!pinned)}
				>
					{action}
				</Button>
			)}
			{updatePin.isError && (
				<div role="alert" className="max-w-full break-words">
					<Text role="label" tone="error">
						{errorMessage(updatePin.error)}
					</Text>
				</div>
			)}
		</>
	);
}

export function TediSessions({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const list = useQuery(
		osQuery.tedis.listSessionStates.queryOptions({ input: { tediId } }),
	);
	const [target, setTarget] = useState<{
		sessionKey: string;
		label: string;
	} | null>(null);
	const remove = useMutation({
		mutationFn: (sessionKey: string) =>
			osApi.tedis.deleteSession({ tediId, sessionKey }),
		onSuccess: () => setTarget(null),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
	});
	const rename = useMutation({
		mutationFn: (input: { sessionKey: string; title: string }) =>
			osApi.tedis.updateSessionState({ tediId, ...input }),
		onSuccess: () => setEditing(null),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
	});
	const [editing, setEditing] = useState<{
		sessionKey: string;
		draft: string;
	} | null>(null);
	const canManage = useCanManageTedis();
	const [age, setAge] = useState<(typeof AGE_OPTIONS)[number]["value"]>("30");
	const [bulk, setBulk] = useState<{ days: number; count: number } | null>(
		null,
	);
	const [bulkOpen, setBulkOpen] = useState(false);
	const [emptyDays, setEmptyDays] = useState<number | null>(null);
	const preview = useMutation({
		mutationFn: (days: number) =>
			osApi.tedis.deleteSessions({
				tediId,
				olderThanDays: days,
				dryRun: true,
			}),
		onSuccess: (result, days) => {
			if (result.matched.length === 0) {
				setEmptyDays(days);
				return;
			}
			setEmptyDays(null);
			setBulk({ days, count: result.matched.length });
			setBulkOpen(true);
		},
	});
	const removeOlder = useMutation({
		mutationFn: (days: number) =>
			osApi.tedis.deleteSessions({
				tediId,
				olderThanDays: days,
				dryRun: false,
			}),
		onSuccess: () => setBulkOpen(false),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
	});
	const sessions = (
		list.data?.states.filter((state) => !state.deletedAt) ?? []
	).sort((a, b) => Number(!!b.pinnedAt) - Number(!!a.pinnedAt));

	return (
		<section className="grid min-w-0 gap-3" aria-label="Sessions">
			<SectionTitle>Sessions</SectionTitle>
			<ListState
				query={list}
				label="sessions"
				isEmpty={sessions.length === 0}
				empty={
					<ListEmpty
						title="No sessions yet"
						description="A session starts when someone chats with this tedi. Open a chat to start one."
						action={
							<Button
								variant="outline"
								size="sm"
								render={<OsRouterLink to="/chat" search={{}} />}
							>
								Open chat
							</Button>
						}
					/>
				}
			>
				<ul className="grid gap-2">
					{sessions.map((state) => {
						const label = state.title ?? "Untitled session";
						return (
							<li
								key={`${tediId}:${state.sessionKey}`}
								className="flex flex-wrap items-center gap-2"
							>
								{canManage && editing?.sessionKey === state.sessionKey ? (
									<form
										className="flex flex-wrap items-center gap-2"
										onSubmit={(event) => {
											event.preventDefault();
											const title = editing.draft.trim();
											if (title) {
												rename.mutate({
													sessionKey: state.sessionKey,
													title,
												});
											}
										}}
									>
										<Input
											size="sm"
											aria-label={`Session title for ${label}`}
											value={editing.draft}
											maxLength={80}
											autoFocus
											onChange={(event) =>
												setEditing({
													sessionKey: state.sessionKey,
													draft: event.target.value,
												})
											}
										/>
										<Button
											type="submit"
											variant="outline"
											size="sm"
											loading={rename.isPending}
										>
											Save
										</Button>
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => setEditing(null)}
										>
											Cancel
										</Button>
										{rename.isError && (
											<div role="alert" className="max-w-full break-words">
												<Text role="label" tone="error">
													{errorMessage(
														rename.error,
														"Could not rename the session.",
													)}
												</Text>
											</div>
										)}
									</form>
								) : (
									<>
										<Text
											role="label"
											className="flex min-w-0 items-start gap-1.5 break-words"
										>
											{state.pinnedAt && (
												<>
													<span className="flex h-lh shrink-0 items-center">
														<PushPin
															aria-hidden="true"
															size={12}
															weight="fill"
														/>
													</span>
													<span className="sr-only">Pinned</span>
												</>
											)}
											<span className="min-w-0">{label}</span>
										</Text>
										{canManage && (
											<Button
												variant="outline"
												size="sm"
												aria-label={`Rename session ${label}`}
												onClick={() => {
													rename.reset();
													setEditing({
														sessionKey: state.sessionKey,
														draft: label,
													});
												}}
											>
												Rename
											</Button>
										)}
									</>
								)}
								{canManage && (
									<>
										<SessionPin
											tediId={tediId}
											sessionKey={state.sessionKey}
											label={label}
											pinned={!!state.pinnedAt}
											editing={editing?.sessionKey === state.sessionKey}
										/>
										<Button
											variant="outline"
											size="sm"
											aria-label={`Delete session ${label}`}
											onClick={() => {
												remove.reset();
												setTarget({ sessionKey: state.sessionKey, label });
											}}
										>
											Delete
										</Button>
									</>
								)}
							</li>
						);
					})}
				</ul>
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Advanced: session keys
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<dl className="m-0 grid gap-2 pt-2">
							{sessions.map((state) => (
								<div key={state.sessionKey} className="min-w-0">
									<dt className="type-tedix-label text-kumo-subtle">
										{state.title ?? "Untitled session"}
									</dt>
									<dd className="m-0">
										<CopyableId value={state.sessionKey} label="session key" />
									</dd>
								</div>
							))}
						</dl>
					</CollapsibleDefaultContent>
				</Collapsible>
			</ListState>
			{canManage && (
				<div
					className="grid gap-2"
					role="group"
					aria-label="Delete older sessions"
				>
					<Text role="label" tone="secondary">
						Delete sessions with no activity in the last
					</Text>
					<div className="flex flex-wrap items-center gap-2">
						<SegmentedControl
							ariaLabel="Session age"
							compact
							value={age}
							options={AGE_OPTIONS}
							onValueChange={(value) => {
								setAge(value);
								setEmptyDays(null);
								preview.reset();
							}}
						/>
						<Button
							variant="outline"
							size="sm"
							loading={preview.isPending}
							onClick={() => {
								removeOlder.reset();
								preview.mutate(Number(age));
							}}
						>
							Delete older sessions
						</Button>
					</div>
					{emptyDays !== null && (
						<Text role="label" tone="secondary">
							No sessions have been idle for more than {emptyDays} days.
						</Text>
					)}
					{preview.isError && (
						<div role="alert" className="max-w-full break-words">
							<Text role="label" tone="error">
								{errorMessage(
									preview.error,
									"Could not count the older sessions.",
								)}
							</Text>
						</div>
					)}
				</div>
			)}
			<ConfirmDialog
				open={canManage && target !== null}
				onOpenChange={(open) => {
					if (!open) setTarget(null);
				}}
				title="Delete this session?"
				description={`“${target?.label ?? ""}” is removed from this tedi's session list.`}
				confirmLabel="Delete session"
				pendingLabel="Deleting…"
				retryLabel="Try again"
				destructive
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => target && remove.mutate(target.sessionKey)}
			/>
			<ConfirmDialog
				open={bulkOpen}
				onOpenChange={setBulkOpen}
				title={`Delete ${sessionCount(bulk?.count ?? 0)}?`}
				description={`${sessionCount(bulk?.count ?? 0)} with no activity in the last ${bulk?.days ?? 0} days will be removed from this tedi's session list. The main session is kept.`}
				confirmLabel="Delete sessions"
				pendingLabel="Deleting…"
				retryLabel="Try again"
				destructive
				isPending={removeOlder.isPending}
				error={removeOlder.error}
				onConfirm={() => bulk && removeOlder.mutate(bulk.days)}
			/>
		</section>
	);
}
