import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { BrowsedFact } from "@tedix/api-contract/schemas/memory-browser";
import type { WorkspaceMemoryMode } from "@tedix/api-contract/schemas/memory-revision";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { CURRENT_PRIORITIES_MAX_CHARS } from "@tedix/api-contract/schemas/user-settings";
import { useDeferredValue, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { Collection, SettingsSection } from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { LoadingArea } from "@/components/loading-area";
import { FactOrigin, factSource } from "@/components/memory-fact-origin";
import { useChatPersonalWorkspace } from "@/components/use-chat-personal-workspace";
import { osApi } from "@/lib/api";
import { memorySearchSchema } from "@/lib/memory-browser";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";

const FACTS_PER_PAGE = 10;

/** Everything Tedix keeps about the signed-in person, in one place. */
export function PersonalMemory() {
	const { personal } = useChatPersonalWorkspace({ needsFreshChat: false });
	const ownerId = personal.data?.workspace?.ownerUserId ?? null;
	const workspaces = useQuery(
		osQuery.osWorkspaces.workspaces.list.queryOptions({
			input: { status: "active", limit: 100 },
		}),
	);
	const own = (workspaces.data?.items ?? []).filter(
		(workspace) =>
			workspace.visibility === "private" && workspace.ownerUserId === ownerId,
	);
	return (
		<>
			<Priorities />
			<LearnedFacts
				workspaceNames={new Map(own.map(({ id, name }) => [id, name]))}
			/>
			<TediNotes ownerId={ownerId} />
			<LearningSettings
				workspaces={own}
				isPending={workspaces.isPending || personal.isPending}
				error={workspaces.error ?? personal.error}
				onRetry={() => {
					void workspaces.refetch();
					void personal.refetch();
				}}
			/>
		</>
	);
}

function Priorities() {
	const queryClient = useQueryClient();
	const options = osQuery.userSettings.getPriorities.queryOptions({
		input: {},
	});
	const query = useQuery(options);
	const [editing, setEditing] = useState<string | null>(null);
	const [removing, setRemoving] = useState(false);
	const save = useMutation({
		mutationFn: (text: string) =>
			osApi.userSettings.savePriorities({
				text,
				expectedRevision: query.data?.revision ?? 0,
			}),
		onSuccess: (saved) => {
			queryClient.setQueryData(options.queryKey, saved);
			setEditing(null);
			setRemoving(false);
		},
		// Somebody's other tab or a chat may have saved first.
		onError: () => void query.refetch(),
	});
	const text = query.data?.text ?? "";
	return (
		<SettingsSection
			heading={germanCopy("Your priorities", "Deine Prioritäten")}
			headingId="memory-priorities"
			description={germanCopy(
				"What you said matters most now. Agents use it only in chats nobody else can open.",
				"Was dir gerade am wichtigsten ist. Agenten verwenden diese Angaben nur in Chats, die niemand sonst öffnen kann.",
			)}
		>
			{query.isPending ? (
				<LoadingArea
					label={germanCopy(
						"Loading your priorities",
						"Deine Prioritäten werden geladen",
					)}
				/>
			) : null}
			{query.isError ? (
				<LoadError
					title={germanCopy(
						"Your priorities couldn’t be loaded",
						"Deine Prioritäten konnten nicht geladen werden",
					)}
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : null}
			{query.data ? (
				<div className="grid gap-3">
					{editing !== null ? (
						<>
							<Textarea
								aria-label={germanCopy(
									"Your priorities, one per line",
									"Deine Prioritäten, eine pro Zeile",
								)}
								value={editing}
								maxLength={CURRENT_PRIORITIES_MAX_CHARS}
								onChange={(event) => setEditing(event.target.value)}
							/>
							{save.isError ? (
								<Text role="caption">{errorMessage(save.error)}</Text>
							) : null}
						</>
					) : text ? (
						<div className="grid gap-1">
							<Text className="whitespace-pre-wrap wrap-anywhere">{text}</Text>
							{query.data.confirmedAt ? (
								<Text role="caption" tone="secondary">
									{germanCopy("You confirmed this on", "Von dir bestätigt am")}{" "}
									{absoluteTime(query.data.confirmedAt)}
								</Text>
							) : null}
						</div>
					) : (
						<Text tone="secondary">
							{germanCopy(
								"None saved. Add them here, or tell an agent in chat.",
								"Noch keine gespeichert. Füge sie hier hinzu oder teile sie einem Agenten im Chat mit.",
							)}
						</Text>
					)}
					<div className="flex flex-wrap gap-2">
						{editing !== null ? (
							<>
								<Button
									disabled={
										save.isPending || !editing.trim() || editing.trim() === text
									}
									onClick={() => save.mutate(editing.trim())}
								>
									{save.isPending
										? germanCopy("Saving…", "Wird gespeichert …")
										: germanCopy("Save", "Speichern")}
								</Button>
								<Button
									variant="ghost"
									disabled={save.isPending}
									onClick={() => setEditing(null)}
								>
									{germanCopy("Cancel", "Abbrechen")}
								</Button>
							</>
						) : (
							<>
								<Button
									variant="outline"
									onClick={() => {
										save.reset();
										setEditing(text);
									}}
								>
									{text
										? germanCopy("Edit", "Bearbeiten")
										: germanCopy("Add priorities", "Prioritäten hinzufügen")}
								</Button>
								{text ? (
									<Button
										variant="outline"
										onClick={() => {
											save.reset();
											setRemoving(true);
										}}
									>
										{germanCopy("Remove", "Entfernen")}
									</Button>
								) : null}
							</>
						)}
					</div>
				</div>
			) : null}
			<ConfirmDialog
				open={removing}
				onOpenChange={setRemoving}
				title={germanCopy(
					"Remove your priorities?",
					"Deine Prioritäten entfernen?",
				)}
				description={germanCopy(
					"Agents stop using them from your next message. What was already written in chats stays.",
					"Ab deiner nächsten Nachricht verwenden Agenten sie nicht mehr. Bestehende Chatnachrichten bleiben erhalten.",
				)}
				confirmLabel={germanCopy("Remove", "Entfernen")}
				pendingLabel={germanCopy("Removing…", "Wird entfernt …")}
				cancelLabel={germanCopy("Cancel", "Abbrechen")}
				retryLabel={germanCopy("Try again", "Erneut versuchen")}
				destructive
				isPending={save.isPending}
				error={save.error}
				onConfirm={() => save.mutate("")}
			/>
		</SettingsSection>
	);
}

function LearnedFacts({
	workspaceNames,
}: {
	workspaceNames: ReadonlyMap<string, string>;
}) {
	const [typed, setTyped] = useState("");
	const search = useDeferredValue(typed.trim());
	const [page, setPage] = useState(0);
	const query = useQuery({
		...osQuery.memoryGraph.browse.queryOptions({
			input: {
				view: "observations",
				mine: true,
				...(search ? { search } : {}),
				limit: FACTS_PER_PAGE,
				offset: page * FACTS_PER_PAGE,
			},
		}),
		placeholderData: keepPreviousData,
	});
	const facts = query.data?.facts;
	const heading = germanCopy(
		"Learned from your chats",
		"Aus deinen Chats gelernt",
	);
	return (
		<SettingsSection
			heading={heading}
			headingId="memory-facts"
			description={germanCopy(
				"Facts agents picked up in your private workspaces, and what your personal tedi learned. Each one says who can read it.",
				"Was Agenten in deinen privaten Arbeitsbereichen und dein persönlicher Tedi gelernt haben. Bei jedem Eintrag steht, wer ihn lesen darf.",
			)}
		>
			{facts?.length || typed || page ? (
				<Input
					type="search"
					aria-label={germanCopy(
						"Search what was learned",
						"Gelerntes durchsuchen",
					)}
					placeholder={germanCopy("Search", "Suchen")}
					value={typed}
					onChange={(event) => {
						setTyped(event.target.value);
						setPage(0);
					}}
				/>
			) : null}
			{query.isPending ? (
				<LoadingArea
					label={germanCopy(
						"Loading what was learned",
						"Gelerntes wird geladen",
					)}
				/>
			) : null}
			{query.isError ? (
				<LoadError
					title={germanCopy(
						"What was learned couldn’t be loaded",
						"Gelerntes konnte nicht geladen werden",
					)}
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : null}
			{facts?.length === 0 ? (
				<Text tone="secondary">
					{search
						? germanCopy(
								"Nothing found. Try other words.",
								"Keine Treffer. Suche nach anderen Begriffen.",
							)
						: page
							? germanCopy(
									"Nothing more here.",
									"Hier gibt es keine weiteren Einträge.",
								)
							: germanCopy(
									"Nothing yet. Facts appear here after you chat with a tedi in a private workspace.",
									"Noch keine Einträge. Was ein Tedi in einem privaten Chat lernt, erscheint hier.",
								)}
				</Text>
			) : null}
			{facts?.length ? (
				<Collection aria-label={heading} className="[&>li]:px-4 [&>li]:py-3">
					{facts.map((fact) => (
						<li key={fact.id}>
							<LearnedFact fact={fact} workspaceNames={workspaceNames} />
						</li>
					))}
				</Collection>
			) : null}
			{page > 0 || query.data?.nextOffset ? (
				<div className="flex gap-2">
					<Button
						variant="outline"
						disabled={page === 0 || query.isFetching}
						onClick={() => setPage(page - 1)}
					>
						{germanCopy("Newer", "Neuere")}
					</Button>
					<Button
						variant="outline"
						disabled={!query.data?.nextOffset || query.isFetching}
						onClick={() => setPage(page + 1)}
					>
						{germanCopy("Older", "Ältere")}
					</Button>
				</div>
			) : null}
			<Text role="caption" tone="secondary">
				{germanCopy(
					"What agents learned from tasks and shared work is in",
					"Was Agenten aus Aufgaben und gemeinsamer Arbeit gelernt haben, findest du unter",
				)}{" "}
				<Link
					to="/brain"
					search={memorySearchSchema.parse({ tab: "observations" })}
					className="underline underline-offset-2"
				>
					Brain
				</Link>
				.
			</Text>
		</SettingsSection>
	);
}

function LearnedFact({
	fact,
	workspaceNames,
}: {
	fact: BrowsedFact;
	workspaceNames: ReadonlyMap<string, string>;
}) {
	const [open, setOpen] = useState(false);
	const [kind, id = ""] = (fact.sourceSessionId ?? "").split(":");
	const workspace = kind === "workspace" ? workspaceNames.get(id) : undefined;
	const date = fact.updatedAt ?? fact.createdAt;
	return (
		<div className="grid gap-1">
			<Text className="whitespace-pre-wrap wrap-anywhere">{fact.content}</Text>
			<Text role="caption" tone="secondary">
				{factSource(fact)}
				{workspace ? ` in ${workspace}` : ""}
				{date ? ` · ${absoluteTime(date)}` : ""}
			</Text>
			<Collapsible open={open} onOpenChange={setOpen}>
				<CollapsibleDefaultTrigger>
					{germanCopy("Correct or delete", "Korrigieren oder löschen")}
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<FactOrigin fact={fact} onDeleted={() => setOpen(false)} />
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}

function TediNotes({ ownerId }: { ownerId: string | null }) {
	const tedis = useQuery(
		osQuery.tedis.list.queryOptions({ input: { limit: 100 } }),
	);
	const own = (tedis.data?.data ?? []).filter(
		(tedi) => tedi.scope === "personal" && tedi.ownerUserId === ownerId,
	);
	if (!ownerId || !own.length) return null;
	return (
		<SettingsSection
			heading={germanCopy(
				"Notes your personal tedi carries",
				"Notizen deines persönlichen Tedis",
			)}
			headingId="memory-notes"
			description={germanCopy(
				"It reads these in every chat with you, except a chat without memory.",
				"Dein Tedi liest sie in jedem Chat mit dir, außer in Chats ohne Gedächtnis.",
			)}
		>
			<SettingsRows>
				{own.map((tedi) => (
					<SettingsRow key={tedi.id} title={tedi.displayName ?? tedi.name}>
						<Link
							to="/team/$tediId/memory"
							params={{ tediId: tedi.id }}
							className="underline underline-offset-2"
						>
							{germanCopy("Read and edit", "Lesen und bearbeiten")}
						</Link>
					</SettingsRow>
				))}
			</SettingsRows>
		</SettingsSection>
	);
}

function LearningSettings({
	workspaces,
	isPending,
	error,
	onRetry,
}: {
	workspaces: readonly Pick<OsWorkspace, "id" | "name">[];
	isPending: boolean;
	error: Error | null;
	onRetry: () => void;
}) {
	return (
		<SettingsSection
			heading={germanCopy(
				"Where agents learn from you",
				"Wo Agenten von dir lernen",
			)}
			headingId="memory-learning"
			description={germanCopy(
				"Your private workspaces. Off keeps nothing new; what was already kept stays until you delete it. To keep one chat out, start it without memory with the ghost button beside the message box.",
				"In deinen privaten Arbeitsbereichen speichert „Aus“ nichts Neues. Bestehende Einträge bleiben, bis du sie löschst. Für einen einzelnen Chat ohne Gedächtnis nutze die Schaltfläche mit dem Geist neben dem Eingabefeld.",
			)}
		>
			{isPending ? (
				<LoadingArea
					label={germanCopy(
						"Loading your workspaces",
						"Deine Arbeitsbereiche werden geladen",
					)}
				/>
			) : null}
			{error ? (
				<LoadError
					title={germanCopy(
						"Your workspaces couldn’t be loaded",
						"Deine Arbeitsbereiche konnten nicht geladen werden",
					)}
					error={error}
					onRetry={onRetry}
				/>
			) : null}
			{!isPending && !error && !workspaces.length ? (
				<Text tone="secondary">
					{germanCopy(
						"You have no private workspace yet. Your first chat creates one.",
						"Du hast noch keinen privaten Arbeitsbereich. Beim ersten Chat wird einer erstellt.",
					)}
				</Text>
			) : null}
			{workspaces.length ? (
				<SettingsRows>
					{workspaces.map((workspace) => (
						<WorkspaceLearning key={workspace.id} workspace={workspace} />
					))}
				</SettingsRows>
			) : null}
		</SettingsSection>
	);
}

function WorkspaceLearning({
	workspace: { id: workspaceId, name },
}: {
	workspace: Pick<OsWorkspace, "id" | "name">;
}) {
	const queryClient = useQueryClient();
	const options = osQuery.osWorkspaces.workspaces.readBrief.queryOptions({
		input: { workspaceId },
	});
	const brief = useQuery(options);
	const change = useMutation({
		mutationFn: (mode: WorkspaceMemoryMode) =>
			osApi.osWorkspaces.workspaces.setMemoryMode({ workspaceId, mode }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: options.queryKey }),
	});
	const mode =
		(change.isPending ? change.variables : undefined) ?? brief.data?.memoryMode;
	return (
		<SettingsRow
			title={name}
			description={
				change.isError
					? germanCopy(
							"This couldn’t be changed. Try again.",
							"Die Änderung ist fehlgeschlagen. Versuche es erneut.",
						)
					: brief.isError
						? germanCopy(
								"This setting couldn’t be read. Reload the page.",
								"Die Einstellung konnte nicht geladen werden. Lade die Seite neu.",
							)
						: undefined
			}
		>
			{mode ? (
				<Select
					value={mode}
					disabled={change.isPending || !brief.data?.canManageMemory}
					onValueChange={(next) => change.mutate(next as WorkspaceMemoryMode)}
				>
					<SelectTrigger
						aria-label={germanCopy(
							`How agents learn in ${name}`,
							`Wie Agenten in „${name}“ lernen`,
						)}
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="manual">
							{germanCopy("Ask me first", "Zuerst nachfragen")}
						</SelectItem>
						<SelectItem value="automatic">
							{germanCopy("Automatically", "Automatisch")}
						</SelectItem>
						<SelectItem value="off">{germanCopy("Off", "Aus")}</SelectItem>
					</SelectContent>
				</Select>
			) : null}
		</SettingsRow>
	);
}
