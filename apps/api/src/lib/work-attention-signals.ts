import type { AttentionResult } from "@tedix/api-contract/schemas/work-attention";
import { ATTENTION_COPY } from "@tedix/api-contract/utils/attention-copy";
import type { readAttentionSources } from "@tedix/db/queries/work-attention";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import type { WorkAgentSessionRow } from "@tedix/db/schema/work-agent-sessions";

export type AttentionSources = Awaited<ReturnType<typeof readAttentionSources>>;
export type AttentionCard = AttentionResult["cards"][number];

function localSource(harness: string | undefined) {
	switch (harness) {
		case "devin":
			return "local_devin";
		case "cursor":
			return "local_cursor";
		case "antigravity":
			return "local_antigravity";
		case "codex":
			return "local_codex";
		case "claude-code":
			return "local_claude";
	}
}

function sessionSource(session: string | null | undefined) {
	if (!session) return;
	const separator = session.indexOf(":");
	return separator < 0 ? undefined : localSource(session.slice(0, separator));
}

export function interactionCard(
	row: NonNullable<AttentionSources["waiting"]>[number],
	attempts: AttentionSources["attempts"],
): AttentionCard {
	return {
		id: row.id,
		title: row.subject,
		projectId:
			row.projectId ??
			attempts.find((attempt) => attempt.workItemId === row.workItemId)
				?.projectId ??
			null,
		who: ATTENTION_COPY.waiting,
		column: "waiting",
		startedAt: row.createdAt,
		heartbeatAt: null,
		note: row.prompt,
		href: `/work/interactions/${row.id}`,
		source: "interaction",
		activitySource: sessionSource(row.creatorSession) ?? "unknown",
	};
}

export function attemptCard(
	row: AttentionSources["attempts"][number],
	sources: AttentionSources,
	sessions: WorkAgentSessionRow[],
	requests: AgentSessionRequestRow[],
	now: Date,
): AttentionCard {
	const session = sessions.find(
		(s) => `${s.harness}:${s.sessionKey}` === row.session,
	);
	const skill = sources.skills.find((s) => s.id === row.runId);
	const run = sources.runs.find((r) => r.id === row.runId);
	const worker = skill?.who || run?.who || row.name;
	const expired =
		!row.outcome && Date.parse(row.expiresAt ?? "") <= now.getTime();
	const stale =
		row.registeredLane &&
		!row.outcome &&
		now.getTime() >=
			(Date.parse(row.heartbeatAt) + Date.parse(row.expiresAt ?? "")) / 2;
	const reportedWait = requests.some(
		(request) =>
			`${request.harness}:${request.sessionKey}` === row.session &&
			request.projectId === row.projectId &&
			request.status === "waiting_on_user",
	);
	const blocked =
		row.outcome ||
		expired ||
		stale ||
		reportedWait ||
		session?.state === "needs_you" ||
		row.state === "waiting";
	const local = sessionSource(row.session);
	// Unnamed attempts use the legacy labels for these three harnesses.
	const fallbackWho =
		local === "local_devin" ||
		local === "local_codex" ||
		local === "local_claude"
			? ATTENTION_COPY[local]
			: ATTENTION_COPY.unknownSource;
	return {
		id: row.id,
		title: row.title,
		projectId: row.projectId,
		who: worker || fallbackWho,
		column:
			row.outcome === "succeeded"
				? "done"
				: blocked
					? "blocked"
					: row.state === "queued"
						? "backlog"
						: "moving",
		startedAt: row.startedAt,
		heartbeatAt: row.heartbeatAt,
		note:
			stale && !expired
				? ATTENTION_COPY.heartbeatOverdue
				: expired
					? ATTENTION_COPY.leaseElapsed
					: session?.summary || row.note || row.state,
		href: `/work/items/${row.workItemId}`,
		source: "attempt",
		factoryName: skill?.title,
		activitySource: skill
			? skill.createdBy === "schedule"
				? "coordinator"
				: "factory"
			: run
				? "cloud_tedi"
				: (local ?? (row.who === "tedi" ? "cloud_tedi" : "unknown")),
		tediName: worker,
		finishedAt: row.finishedAt,
	};
}

export function localSessionCard(
	row: WorkAgentSessionRow,
	fresh: boolean,
	eventToday: boolean,
): AttentionCard {
	const activitySource = localSource(row.harness) ?? "local_claude";
	return {
		id: row.id,
		who: ATTENTION_COPY[activitySource],
		title: row.label,
		projectId: row.projectId,
		column:
			!fresh || row.state === "needs_you" || row.state === "error"
				? "blocked"
				: row.state === "done" && eventToday
					? "done"
					: "moving",
		startedAt: row.stateSince,
		heartbeatAt: row.lastEventAt,
		note: row.summary,
		href: row.workItemId
			? `/work/items/${row.workItemId}`
			: row.projectId
				? `/work/projects/${row.projectId}`
				: "/work?tab=planned&plan=goals",
		source: "session",
		activitySource,
		finishedAt: row.state === "done" ? row.lastEventAt : null,
	};
}

export function skillCard(
	row: AttentionSources["skills"][number],
): AttentionCard {
	return {
		id: row.id,
		who: row.who || ATTENTION_COPY.cloud_tedi,
		title: row.title || ATTENTION_COPY.skillRun,
		projectId: row.projectId,
		column:
			row.status === "completed"
				? "done"
				: ["paused", "failed", "canceled"].includes(row.status)
					? "blocked"
					: row.status === "queued"
						? "backlog"
						: "moving",
		startedAt: row.startedAt || "",
		heartbeatAt: row.heartbeatAt,
		note: row.note || row.status,
		href: `/work/executions/${row.id}`,
		source: "skill",
		activitySource: row.createdBy === "schedule" ? "coordinator" : "factory",
		tediName: row.who,
		factoryName: row.title,
		finishedAt: row.finishedAt,
	};
}

export function tediRunCard(
	row: AttentionSources["runs"][number],
): AttentionCard {
	const finished = ["completed", "failed", "canceled"].includes(row.status);
	return {
		id: row.id,
		who: row.who || ATTENTION_COPY.cloud_tedi,
		title: row.title || ATTENTION_COPY.tediRun,
		projectId: null,
		column:
			row.status === "completed"
				? "done"
				: row.status === "requires_approval"
					? "waiting"
					: finished
						? "blocked"
						: row.status === "queued"
							? "backlog"
							: "moving",
		startedAt: row.startedAt,
		heartbeatAt: row.heartbeatAt,
		note: row.note || row.status,
		href: `/work/runs/${row.id}`,
		source: "run",
		workspaceId: row.workspaceId,
		activitySource: "cloud_tedi",
		tediName: row.who,
		finishedAt: finished ? row.updatedAt : null,
	};
}

export function reportedLaneCard(
	row: AgentSessionRequestRow,
	attempts: AttentionSources["attempts"],
	reportedDone: boolean,
	now: Date,
): AttentionCard {
	const parent = attempts.find(
		(attempt) =>
			attempt.session === `${row.harness}:${row.sessionKey}` &&
			!attempt.outcome &&
			Date.parse(attempt.expiresAt ?? "") > now.getTime(),
	);
	const activitySource = localSource(row.harness) ?? "local_claude";
	return {
		id: row.id,
		who: ATTENTION_COPY[activitySource],
		title: row.text,
		projectId: row.projectId ?? parent?.projectId ?? null,
		column: reportedDone ? "done" : "blocked",
		startedAt: row.sourceAt,
		heartbeatAt: null,
		note: reportedDone
			? row.evidence || ATTENTION_COPY.reportedComplete
			: parent
				? ATTENTION_COPY.childUnconfirmed
				: ATTENTION_COPY.laneUnconfirmed,
		href: parent ? `/work/items/${parent.workItemId}` : "/work/needs-you",
		source: "reported_lane",
		activitySource,
		finishedAt: reportedDone ? row.statusChangedAt : null,
	};
}

export function backlogCard(
	row: AttentionSources["backlog"][number],
	now: Date,
): AttentionCard {
	const deadline = row.observer === 1 ? row.deadline : null;
	const overdue = deadline && Date.parse(deadline) <= now.getTime();
	return {
		id: row.id,
		who: deadline ? "Ship observer" : ATTENTION_COPY.unassigned,
		title: row.title,
		projectId: row.projectId,
		column: deadline
			? overdue && !row.diagnosis
				? "blocked"
				: "waiting"
			: "backlog",
		startedAt: row.createdAt,
		heartbeatAt: null,
		note: deadline
			? row.diagnosis
				? `Diagnosis: ${row.diagnosis}`
				: `${overdue ? "Missed promise" : "Promise"}: no red Ship older than 30 min without a diagnosis; due ${deadline}`
			: ATTENTION_COPY.readyToPickUp,
		href: `/work/items/${row.id}`,
		source: "backlog",
	};
}

export function formatAttentionCard(card: AttentionCard): AttentionCard {
	return {
		...card,
		who: card.who.slice(0, 120),
		title: card.title.slice(0, 160),
		note: card.note.slice(0, 300),
	};
}
