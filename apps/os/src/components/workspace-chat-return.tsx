import { useEffect, useEffectEvent, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { osApi } from "@/lib/api";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";
import { germanCopy } from "@/shared/os-copy-de";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { latestLinkedWork } from "./workspace-chat-linked-work";

type Visit = {
	seq: number;
	at?: string;
	decisions: string[];
	work: Record<string, string>;
};

type Change = { label: string } & (
	| { href: string }
	| { chat: string; decision?: boolean; messages?: number }
);

export function newMessagesLabel(count: number) {
	return germanCopy(
		`${count} new ${count === 1 ? "message" : "messages"}`,
		`${count} ${count === 1 ? "neue Nachricht" : "neue Nachrichten"}`,
	);
}

function readVisit(key: string): Visit | null {
	try {
		const value = JSON.parse(localStorage.getItem(key) ?? "null");
		return Number.isSafeInteger(value?.seq) &&
			Array.isArray(value.decisions) &&
			value.work
			? value
			: null;
	} catch {
		return null;
	}
}

const seenKey = (viewerId: string, workspaceId: string) =>
	`tedix.chat.seen.v1:${JSON.stringify([viewerId, workspaceId])}`;

function readSeen(key: string): string[] {
	try {
		const value = JSON.parse(localStorage.getItem(key) ?? "null");
		return Array.isArray(value) ? value : [];
	} catch {
		return [];
	}
}

/**
 * Remembers the replies that finished in the chat on screen, so a later visit
 * does not count them as new. The visit position alone is older than they are.
 * `shown` must not turn true before the Brief's visit starts, or a reply from
 * while the person was away would count as watched.
 */
export function useRememberSeenReplies(
	workspaceId: string,
	state: WorkspaceChatState,
	shown: boolean,
) {
	const { conversationId, turns, viewerId } = state;
	const ready = shown && state.conversationsLoaded;
	useEffect(() => {
		if (!ready || !viewerId || document.hidden) return;
		const key = seenKey(viewerId, workspaceId);
		const seen = readSeen(key);
		const added = turns.filter(
			(turn) =>
				turn.conversationId === conversationId &&
				turn.replyDone &&
				!seen.includes(turn.turnId),
		);
		if (!added.length) return;
		try {
			localStorage.setItem(
				key,
				JSON.stringify(
					[...seen, ...added.map((turn) => turn.turnId)].slice(-200),
				),
			);
		} catch {
			// Without storage the reply is only counted again.
		}
	}, [conversationId, ready, turns, viewerId, workspaceId]);
}

async function changedActivity(
	workspaceId: string,
	previous: Visit | null,
	viewerIds: ReadonlySet<string>,
	seen: ReadonlySet<string>,
) {
	const files = new Map<string, Change>();
	const chats = new Map<string, number>();
	let seq = previous?.seq ?? 0;
	let before: string | undefined;
	do {
		const page = await osApi.osWorkspaces.workspaces.activity({
			workspaceId,
			kinds: ["output", "run"],
			limit: 100,
			before,
		});
		for (const item of page.items) {
			if (item.workspaceId !== workspaceId) continue;
			seq = Math.max(seq, item.seq);
			if (
				!previous ||
				item.seq <= previous.seq ||
				(item.actor.kind === "user" && viewerIds.has(item.actor.id))
			)
				continue;
			if (item.kind === "output" && !files.has(item.entityId)) {
				files.set(item.entityId, {
					label: `${germanCopy("Updated", "Aktualisiert")} · ${item.title || germanCopy("File", "Datei")}`,
					href: `/outputs/${encodeURIComponent(item.entityId)}`,
				});
			} else if (
				item.conversationId &&
				previous.at &&
				!seen.has(item.entityId)
			) {
				chats.set(
					item.conversationId,
					(chats.get(item.conversationId) ?? 0) + 1,
				);
			}
		}
		before =
			previous && page.items.every((item) => item.seq > previous.seq)
				? (page.next ?? undefined)
				: undefined;
	} while (before);
	return { seq, files: [...files.values()], chats };
}

async function workChangedByOthers(
	workItemId: string,
	since: string,
	viewerIds: ReadonlySet<string>,
) {
	let cursor: { at: string; id: string } | undefined;
	do {
		const page = await osApi.workItems.listActivity({
			workItemId,
			cursor,
			limit: 50,
		});
		for (const event of page.events) {
			if (event.createdAt <= since) return false;
			if (
				event.authorId &&
				(event.authorType !== "user" || !viewerIds.has(event.authorId))
			)
				return true;
		}
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return false;
}

async function changedWork(
	state: WorkspaceChatState,
	previous: Visit | null,
	viewerIds: ReadonlySet<string>,
) {
	const cards = latestLinkedWork(
		state.turns.filter((turn) => turn.conversationId === state.conversationId),
	);
	const work = { ...previous?.work };
	const changes: Change[] = [];
	// Chat cards identify the assignments. A later run may have replaced a hold.
	for (let i = 0; i < cards.length; i += 10) {
		const batch = cards.slice(i, i + 10);
		const workItemIds = batch.map((card) => card.workItemId);
		const [queue, attempts] = await Promise.all([
			osApi.workItems.listReadinessProjection({ workItemIds, limit: 10 }),
			osApi.workItems.listAttemptCliProjection({ workItemIds, limit: 1 }),
		]);
		for (const card of batch) {
			const id = card.workItemId;
			const row = queue.data.find((entry) => entry.workItem.id === id);
			const run = attempts.pages?.find((page) => page.workItemId === id)
				?.data[0];
			const status = row?.readiness.state;
			const decision =
				status === "approval_blocked" ||
				(row && run?.outcome === "waiting_on_user" && status !== "ready");
			const stalled =
				row &&
				(status?.endsWith("_blocked") ||
					row.readiness.attemptLimitReached ||
					run?.runtimeState === "paused" ||
					run?.runtimeState === "waiting" ||
					run?.runtimeState === "failed" ||
					run?.runtimeState === "expired");
			const version = JSON.stringify([
				status,
				run?.id,
				run?.runtimeState,
				run?.outcome,
				row?.workItem.version,
			]);
			work[id] = version;
			if (
				!row ||
				!previous?.at ||
				previous.work[id] === version ||
				!(await workChangedByOthers(id, previous.at, viewerIds))
			)
				continue;
			const label = decision
				? germanCopy("Needs a decision", "Wartet auf eine Entscheidung")
				: stalled
					? germanCopy("Stalled", "Ins Stocken geraten")
					: run?.runtimeState === "queued"
						? germanCopy("Queued", "In der Warteschlange")
						: germanCopy("Task updated", "Aufgabe aktualisiert");
			changes.push({
				label: `${label} · ${row?.workItem.title || card.title}`,
				href: `/work/items/${encodeURIComponent(id)}`,
			});
		}
	}
	return { work, changes };
}

async function loadVisit(
	workspaceId: string,
	state: WorkspaceChatState,
	previous: Visit | null,
	viewerIds: ReadonlySet<string>,
	seen: ReadonlySet<string>,
) {
	const at = new Date().toISOString();
	const [{ seq, files, chats }, { work, changes }] = await Promise.all([
		changedActivity(workspaceId, previous, viewerIds, seen),
		changedWork(state, previous, viewerIds),
	]);
	const decisions = state.waiting.map((request) => request.approvalId);
	const requests: Change[] = [];
	const replies: Change[] = [];
	for (const row of state.conversations) {
		if (!previous || row.archivedAt) continue;
		const title = row.title || "Chat";
		if (
			state.waiting.some(
				(request) =>
					request.conversationId === row.id &&
					!previous.decisions.includes(request.approvalId),
			)
		) {
			requests.push({
				label: `${germanCopy("Needs a decision", "Wartet auf eine Entscheidung")} · ${title}`,
				chat: row.id,
				decision: true,
			});
		} else {
			const messages = chats.get(row.id);
			if (messages)
				replies.push({
					label: `${newMessagesLabel(messages)} · ${title}`,
					chat: row.id,
					messages,
				});
		}
	}
	return {
		visit: { seq, work, at, decisions },
		changes: [...requests, ...changes, ...files, ...replies],
	};
}

export function useWorkspaceChatReturn(
	workspaceId: string,
	state: WorkspaceChatState,
	ready: boolean,
) {
	const key =
		ready && state.conversationsLoaded && state.viewerId
			? `tedix.chat.visit.v1:${JSON.stringify([state.viewerId, workspaceId])}`
			: null;
	const queryClient = useQueryClient();
	const [summary, setChanges] = useState<Change[]>([]);
	const currentState = useEffectEvent(() => state);
	useEffect(() => {
		let generation = 0;
		function visit() {
			const token = ++generation;
			setChanges([]);
			if (!key || document.hidden) return;
			const previous = readVisit(key);
			const state = currentState();
			// Read now: the chat adds what this load shows right afterwards.
			const seen = new Set(
				readSeen(seenKey(state.viewerId ?? "", workspaceId)),
			);
			void queryClient
				.fetchQuery(userProfileQueryOptions())
				.then(({ id }) =>
					loadVisit(
						workspaceId,
						state,
						previous,
						new Set([id, state.viewerId ?? id]),
						seen,
					),
				)
				.then(({ visit, changes }) => {
					if (token !== generation || document.hidden) return;
					localStorage.setItem(key, JSON.stringify(visit));
					setChanges(changes);
				})
				.catch(() => {
					// A failed read or unavailable storage must leave the last visit intact.
				});
		}
		visit();
		document.addEventListener("visibilitychange", visit);
		return () => {
			generation++;
			document.removeEventListener("visibilitychange", visit);
		};
	}, [key, queryClient, workspaceId]);
	return summary.filter(
		(change) =>
			"href" in change ||
			(state.conversations.some(
				(row) => row.id === change.chat && !row.archivedAt,
			) &&
				(!change.decision ||
					state.waiting.some(
						(request) => request.conversationId === change.chat,
					))),
	);
}

export function BriefChanges({
	changes,
	select,
}: {
	changes: Change[];
	select: (id: string) => void;
}) {
	const [expanded, setExpanded] = useState(false);
	if (!changes.length) return null;
	const heading = germanCopy(
		"Since your last visit",
		"Seit deinem letzten Besuch",
	);
	return (
		<section aria-label={heading} className="grid gap-1">
			<h3 className="type-tedix-label">{heading}</h3>
			<ul>
				{changes.slice(0, expanded ? undefined : 3).map((change) => (
					<li
						className="truncate"
						key={"href" in change ? change.href : change.chat}
					>
						{"href" in change ? (
							<Link href={change.href}>
								{sanitizeUntrustedText(change.label)}
							</Link>
						) : (
							<Button
								size="sm"
								variant="ghost"
								onClick={() => select(change.chat)}
							>
								{sanitizeUntrustedText(change.label)}
							</Button>
						)}
					</li>
				))}
			</ul>
			{changes.length > 3 && (
				<Button
					size="sm"
					variant="ghost"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded
						? germanCopy("Show fewer", "Weniger anzeigen")
						: germanCopy(
								`Show all ${changes.length} changes`,
								`Alle ${changes.length} Änderungen anzeigen`,
							)}
				</Button>
			)}
		</section>
	);
}
