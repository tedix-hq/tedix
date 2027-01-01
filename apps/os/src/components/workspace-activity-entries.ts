import type { WorkspaceActivityItem } from "@tedix/api-contract/schemas/workspace-feed";

type Outcome = NonNullable<WorkspaceActivityItem["action"]>["outcome"];

/** What was done, in the three forms a sentence needs. */
type Deed = {
	/** "archived" in "Luz archived Plan". */
	past: string;
	/** "archive" in "Luz asked to archive Plan". */
	base: string;
	/** The sentence names a file after the verb. */
	file: boolean;
	/** Entries that record the same change share a group. */
	group?: "created" | "changed" | "archived" | "details";
};

const DEEDS = {
	registeredSchedule: {
		past: "registered a scheduled run",
		base: "register a scheduled run",
		file: false,
	},
	created: {
		past: "created",
		base: "create",
		file: true,
		group: "created",
	},
	changed: {
		past: "changed",
		base: "change",
		file: true,
		group: "changed",
	},
	renamed: {
		past: "renamed",
		base: "rename",
		file: true,
		group: "details",
	},
	moved: { past: "moved", base: "move", file: true },
	archived: {
		past: "archived",
		base: "archive",
		file: true,
		group: "archived",
	},
	restored: {
		past: "restored",
		base: "restore",
		file: true,
		group: "details",
	},
	details: {
		past: "changed the details of",
		base: "change the details of",
		file: true,
		group: "details",
	},
	read: { past: "read", base: "read", file: true },
	listedFiles: {
		past: "looked through the files here",
		base: "look through the files here",
		file: false,
	},
	listedTasks: {
		past: "looked at the tasks here",
		base: "look at the tasks here",
		file: false,
	},
	createdTask: {
		past: "created a task",
		base: "create a task",
		file: false,
	},
	readWeb: {
		past: "read a web page",
		base: "read a web page",
		file: false,
	},
	openedSite: {
		past: "opened a new website",
		base: "open a new website",
		file: false,
	},
	showedView: {
		past: "showed a view in the chat",
		base: "show a view in the chat",
		file: false,
	},
	readApp: {
		past: "read an app's code",
		base: "read an app's code",
		file: false,
	},
	createdApp: {
		past: "created an app",
		base: "create an app",
		file: false,
	},
	changedApp: {
		past: "changed an app",
		base: "change an app",
		file: false,
	},
	proposedAppChange: {
		past: "proposed a change to an app",
		base: "propose a change to an app",
		file: false,
	},
	listedSources: {
		past: "looked at the connected sources",
		base: "look at the connected sources",
		file: false,
	},
	readAccount: {
		past: "read a connected account",
		base: "read a connected account",
		file: false,
	},
	changedAccount: {
		past: "changed a connected account",
		base: "change a connected account",
		file: false,
	},
} satisfies Record<string, Deed>;

type DeedName = keyof typeof DEEDS;

/**
 * The deed a recorded agent action stands for; null for chat steps, for the
 * check an app passes before it is created, and for anything with no plain
 * name: a line that says only that something happened tells the reader nothing.
 */
function actionDeed(resource: string, operation: string): DeedName | null {
	if (resource === "app_schedule" && operation === "schedule.registered")
		return "registeredSchedule";
	if (resource === "conversation") return null;
	if (resource === "output" || resource === "outputs") {
		if (operation === "create") return "created";
		if (operation === "archive") return "archived";
		if (operation === "restore") return "restored";
		if (operation === "rename") return "renamed";
		if (operation === "setFolder") return "moved";
		if (operation === "update_metadata") return "details";
		if (operation === "read" || operation === "get") return "read";
		if (operation === "list") return "listedFiles";
		return "changed";
	}
	if (resource === "work")
		return operation === "create" ? "createdTask" : "listedTasks";
	if (resource === "web") return "readWeb";
	if (resource === "web_domain") return "openedSite";
	if (resource === "view") return "showedView";
	if (resource === "app") {
		if (operation === "create") return "createdApp";
		if (/^(read|get|list|grep)/.test(operation)) return "readApp";
		return "changedApp";
	}
	if (resource === "app_draft") return "proposedAppChange";
	if (resource === "app_operation")
		return operation === "read" ? "readApp" : "changedApp";
	if (resource === "resource") return "listedSources";
	if (resource === "connected_account") {
		if (operation === "write") return "changedAccount";
		if (operation === "read") return "readAccount";
	}
	return null;
}

/** One line of the list: who did what to which file, and when. */
export type WorkspaceActivityEntry = {
	id: string;
	at: string;
	deed: DeedName;
	/** The words before the file name, or the whole sentence without one. */
	lead: string;
	/** The file the sentence names; `href` is set only for a file that can be opened. */
	file: { title: string; href: string | null } | null;
	/** The words after the file name. */
	tail: string;
	automaticRun?: { gadgetId: string; triggerId: string };
};

export type WorkspaceActivityNames = {
	/** The signed-in person's id; their own entries read "You". */
	viewerId?: string | null;
	tedis?: Record<string, string>;
	/** File titles by file id, for entries that carry none. */
	files?: Record<string, string>;
};

/**
 * An action the workspace's agent took is recorded under the person whose
 * message it was answering; the sentence still has to say the agent did it.
 */
function byWorkspaceAgent(item: WorkspaceActivityItem): boolean {
	return (
		item.kind === "run" &&
		item.actor.kind !== "service" &&
		(item.action?.surface === "workspace_object" ||
			(item.action?.surface === "output_metadata" &&
				Boolean(item.action.traceId)))
	);
}

function actorName(
	item: WorkspaceActivityItem,
	names: WorkspaceActivityNames,
): string {
	const actor = item.actor;
	if (byWorkspaceAgent(item))
		return actor.kind === "tedi"
			? (names.tedis?.[actor.id] ?? "The agent")
			: "The agent";
	if (actor.kind === "user") {
		if (names.viewerId && actor.id === names.viewerId) return "You";
		return item.actorName ?? "Someone";
	}
	if (actor.kind === "tedi") return names.tedis?.[actor.id] ?? "An agent";
	if (
		actor.kind === "external_agent" ||
		// A scheduled run's own call on an account carries no person.
		item.action?.resource === "connected_account"
	)
		return "The agent";
	// A background save or a request that carried no person.
	return "Someone";
}

function sentence(
	who: string,
	deed: Deed,
	outcome: Outcome,
): { lead: string; tail: string } {
	const you = who === "You";
	if (outcome === "denied")
		return {
			lead: `${who} ${you ? "were" : "was"} not allowed to ${deed.base}`,
			tail: "",
		};
	if (outcome === "needs_approval")
		return { lead: `${who} asked to ${deed.base}`, tail: "" };
	if (outcome === "not_applied")
		return {
			lead: `${who} tried to ${deed.base}`,
			tail: ", but it did not go through",
		};
	if (outcome === "unknown")
		return {
			lead: `${who} tried to ${deed.base}`,
			tail: "; it is not known whether it went through",
		};
	return { lead: `${who} ${deed.past}`, tail: "" };
}

/**
 * Recorded changes as sentences, newest first. Entries of another workspace,
 * file changes the API could not verify, and chat steps are left out. A file
 * change and the agent action that made it are told once.
 */
export function workspaceActivityEntries(
	items: readonly WorkspaceActivityItem[],
	workspaceId: string,
	names: WorkspaceActivityNames = {},
): WorkspaceActivityEntry[] {
	const visible = items.filter(
		(item) =>
			item.workspaceId === workspaceId &&
			(item.kind === "output"
				? Boolean(item.artifact)
				: item.kind === "run" && Boolean(item.action)),
	);
	const titles: Record<string, string> = { ...names.files };
	for (const item of visible)
		if (item.kind === "output" && item.artifact && item.title)
			titles[item.artifact.outputId] ??= item.title;

	// Oldest first, so a rename or a restore can be told from what came before.
	const known = new Map<string, { title: string | null; archived: boolean }>();
	const drafts: (WorkspaceActivityEntry & {
		item: WorkspaceActivityItem;
		outcome: Outcome;
	})[] = [];
	for (const item of [...visible].reverse()) {
		const outputId = item.artifact?.outputId ?? null;
		const before = outputId ? known.get(outputId) : undefined;
		let deed: DeedName | null;
		if (item.action) {
			deed = actionDeed(item.action.resource, item.action.operation);
		} else if (item.summary?.startsWith("Archived ")) {
			deed = "archived";
		} else if (item.summary?.startsWith("Updated ")) {
			deed = before?.archived
				? "restored"
				: before?.title && item.title && before.title !== item.title
					? "renamed"
					: "details";
		} else {
			deed = item.revision <= 1 ? "created" : "changed";
		}
		if (!deed) continue;
		const outcome = item.action?.outcome ?? "applied";
		if (outputId && outcome === "applied")
			known.set(outputId, {
				title: item.title ?? before?.title ?? null,
				archived:
					deed === "archived"
						? true
						: deed === "restored"
							? false
							: (before?.archived ?? false),
			});
		const spec: Deed = DEEDS[deed];
		const title = outputId ? (item.title ?? titles[outputId] ?? null) : null;
		const wording = sentence(actorName(item, names), spec, outcome);
		const folder = item.action?.folderPath;
		if (deed === "moved" && folder !== undefined)
			wording.tail = ` to ${folder ?? "the main Files list"}${wording.tail}`;
		drafts.push({
			id: item.id,
			...(outcome === "applied" && item.action?.automaticRun
				? { automaticRun: item.action.automaticRun }
				: {}),
			at: item.occurredAt,
			deed,
			...wording,
			file: spec.file
				? {
						title: title ?? "a file",
						href: outputId ? `/outputs/${encodeURIComponent(outputId)}` : null,
					}
				: null,
			item,
			outcome,
		});
	}

	// A save is recorded as a file change and, when an agent made it, as that
	// agent's action too: keep the one that names who did it.
	const merged: typeof drafts = [];
	for (const draft of drafts) {
		const group = (DEEDS[draft.deed] as Deed).group;
		const revisionId = draft.item.artifact?.revisionId;
		const twin =
			group &&
			revisionId &&
			draft.outcome === "applied" &&
			draft.item.action?.surface !== "output_metadata"
				? merged.findIndex(
						(other) =>
							other.outcome === "applied" &&
							other.item.action?.surface !== "output_metadata" &&
							other.item.kind !== draft.item.kind &&
							other.item.artifact?.revisionId === revisionId &&
							(DEEDS[other.deed] as Deed).group === group &&
							(group === "details" || group === "archived"
								? Date.parse(other.at) === Date.parse(draft.at)
								: Math.abs(Date.parse(other.at) - Date.parse(draft.at)) <
									60_000),
					)
				: -1;
		const other = merged[twin];
		if (!other) {
			merged.push(draft);
			continue;
		}
		const named = (entry: (typeof drafts)[number]) =>
			entry.item.actor.kind !== "service";
		// The agent's own record says who really made the change. The store's
		// unsigned note of a rename or archive does not: a person's line wins.
		const agentRecord = (entry: (typeof drafts)[number]) =>
			byWorkspaceAgent(entry.item);
		const keep = agentRecord(draft)
			? draft
			: agentRecord(other) || named(other) || !named(draft)
				? other
				: draft;
		// "restored" and "renamed" say more than "changed the details of".
		const deed =
			[other, draft].find((entry) => entry.deed !== "details")?.deed ??
			keep.deed;
		merged[twin] = {
			...keep,
			deed,
			...sentence(actorName(keep.item, names), DEEDS[deed], keep.outcome),
			file: [keep, other, draft].find(
				(entry) => entry.file && entry.file.title !== "a file",
			)?.file ??
				keep.file ?? { title: "a file", href: null },
		};
	}
	return merged
		.reverse()
		.map(({ item: _item, outcome: _outcome, ...entry }) => entry);
}
