import { useEffect, useEffectEvent, useState } from "react";
import { osApi } from "@/lib/api";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { latestLinkedWork } from "./workspace-chat-linked-work";

type Visit = {
	seq: number;
	chats: Record<string, string | null>;
	decisions: string[];
	work: Record<string, string>;
};

type Change = { label: string } & (
	| { href: string }
	| { chat: string; decision?: boolean }
);

function readVisit(key: string): Visit | null {
	try {
		const value = JSON.parse(localStorage.getItem(key) ?? "null");
		return Number.isSafeInteger(value?.seq) &&
			value.chats &&
			Array.isArray(value.decisions) &&
			value.work
			? value
			: null;
	} catch {
		return null;
	}
}

async function changedFiles(workspaceId: string, previous: Visit | null) {
	const files = new Map<string, Change>();
	let seq = previous?.seq ?? 0;
	let before: string | undefined;
	do {
		const page = await osApi.osWorkspaces.workspaces.activity({
			workspaceId,
			kinds: ["output"],
			limit: 100,
			before,
		});
		for (const item of page.items) {
			if (item.workspaceId !== workspaceId) continue;
			seq = Math.max(seq, item.seq);
			if (!previous || item.seq <= previous.seq || files.has(item.entityId))
				continue;
			files.set(item.entityId, {
				label: `Updated · ${item.title || "File"}`,
				href: `/outputs/${encodeURIComponent(item.entityId)}`,
			});
		}
		before =
			previous && page.items.every((item) => item.seq > previous.seq)
				? (page.next ?? undefined)
				: undefined;
	} while (before);
	return { seq, files: [...files.values()] };
}

async function changedWork(state: WorkspaceChatState, previous: Visit | null) {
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
			if (!previous || previous.work[id] === version) continue;
			const label = decision
				? "Needs a decision"
				: stalled
					? "Stalled"
					: run?.runtimeState === "queued"
						? "Queued"
						: "Task updated";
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
) {
	const [{ seq, files }, { work, changes }] = await Promise.all([
		changedFiles(workspaceId, previous),
		changedWork(state, previous),
	]);
	const chats = Object.fromEntries(
		state.conversations.map((row) => [row.id, row.lastTurnAt]),
	);
	const decisions = state.waiting.map((request) => request.approvalId);
	const requests: Change[] = [];
	const replies: Change[] = [];
	for (const row of state.conversations) {
		if (!previous || row.archivedAt) continue;
		const title = row.title || "Conversation";
		if (
			state.waiting.some(
				(request) =>
					request.conversationId === row.id &&
					!previous.decisions.includes(request.approvalId),
			)
		) {
			requests.push({
				label: `Needs a decision · ${title}`,
				chat: row.id,
				decision: true,
			});
		} else if (row.lastTurnAt && row.lastTurnAt !== previous.chats[row.id]) {
			replies.push({ label: `New messages · ${title}`, chat: row.id });
		}
	}
	return {
		visit: { seq, work, chats, decisions },
		changes: [...requests, ...changes, ...files, ...replies],
	};
}

export function WorkspaceChatReturn({
	workspaceId,
	viewerId,
	state,
	select,
}: {
	workspaceId: string;
	viewerId: string;
	state: WorkspaceChatState;
	select: (id: string) => void;
}) {
	const key = `tedix.chat.visit.v1:${JSON.stringify([viewerId, workspaceId])}`;
	const [summary, setChanges] = useState<Change[]>([]);
	const [expanded, setExpanded] = useState(false);
	const currentState = useEffectEvent(() => state);
	useEffect(() => {
		let generation = 0;
		function visit() {
			const token = ++generation;
			setChanges([]);
			setExpanded(false);
			if (document.hidden) return;
			const previous = readVisit(key);
			void loadVisit(workspaceId, currentState(), previous)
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
	}, [key, workspaceId]);
	const changes = summary.filter(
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
	if (!changes.length) return null;
	return (
		<section
			aria-label="Since your last visit"
			className="max-h-[30%] shrink-0 overflow-auto px-3 py-1 type-tedix-body"
		>
			<div className="flex items-center justify-between">
				<strong>Since your last visit</strong>
				<Button size="sm" variant="ghost" onClick={() => setChanges([])}>
					Dismiss
				</Button>
			</div>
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
								onClick={() => {
									setChanges([]);
									select(change.chat);
								}}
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
					{expanded ? "Show fewer" : `Show all ${changes.length} changes`}
				</Button>
			)}
		</section>
	);
}
