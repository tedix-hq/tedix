import type { AttentionResult } from "@tedix/api-contract/schemas/work-attention";
import { localSessionInactive } from "@tedix/api-contract/utils/attention-copy";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import type { WorkAgentSessionRow } from "@tedix/db/schema/work-agent-sessions";
import {
	type AttentionCard,
	type AttentionSources,
	attemptCard,
	backlogCard,
	formatAttentionCard,
	interactionCard,
	localSessionCard,
	reportedLaneCard,
	skillCard,
	tediRunCard,
} from "./work-attention-signals";

export function buildAttention(
	sources: AttentionSources,
	sessions: WorkAgentSessionRow[],
	requests: AgentSessionRequestRow[],
	now: Date,
	utcOffsetMinutes = 0,
	inactiveAfterMs?: number,
): AttentionResult {
	const cards: AttentionCard[] = [];
	const midnight = new Date(now.getTime() - utcOffsetMinutes * 60_000);
	midnight.setUTCHours(0, 0, 0, 0);
	const today = (at: string | null) =>
		!!at && Date.parse(at) - utcOffsetMinutes * 60_000 >= midnight.getTime();
	const representedSessions = new Set<string>();
	const representedRuns = new Set<string>();
	const representedItems = new Set<string>();
	const waiting = sources.waiting ?? [];
	for (const row of waiting) {
		if (row.creatorSession) representedSessions.add(row.creatorSession);
		cards.push(interactionCard(row, sources.attempts));
		if (row.workItemId) representedItems.add(row.workItemId);
	}
	for (const row of sources.attempts) {
		if (
			waiting.some((interaction) => interaction.workItemId === row.workItemId)
		) {
			if (row.session) representedSessions.add(row.session);
			if (row.runId) representedRuns.add(row.runId);
			continue;
		}
		if (row.outcome && !today(row.finishedAt)) continue;
		if (row.session) representedSessions.add(row.session);
		if (row.runId) representedRuns.add(row.runId);
		if (!row.outcome || row.outcome === "succeeded")
			representedItems.add(row.workItemId);
		cards.push(attemptCard(row, sources, sessions, requests, now));
	}
	for (const row of sessions) {
		if (
			representedSessions.has(`${row.harness}:${row.sessionKey}`) ||
			row.state === "ended"
		)
			continue;
		const fresh = !localSessionInactive(row.lastEventAt, now, inactiveAfterMs);
		const eventToday = today(row.lastEventAt);
		if (!fresh && !eventToday) continue;
		cards.push(localSessionCard(row, fresh, eventToday));
	}
	for (const row of sources.skills) {
		if (
			representedRuns.has(row.id) ||
			(row.workItemId && representedItems.has(row.workItemId))
		)
			continue;
		if (
			["completed", "canceled"].includes(row.status) &&
			!today(row.finishedAt)
		)
			continue;
		cards.push(skillCard(row));
	}
	for (const row of sources.runs) {
		if (representedRuns.has(row.id)) continue;
		if (
			["completed", "failed", "canceled"].includes(row.status) &&
			!today(row.updatedAt)
		)
			continue;
		cards.push(tediRunCard(row));
	}
	for (const row of requests) {
		const reportedDone =
			row.kind === "open_loop" &&
			row.status === "done" &&
			today(row.statusChangedAt);
		if (
			!reportedDone &&
			(!row.laneRunning || row.status === "done" || row.status === "cancelled")
		)
			continue;
		cards.push(reportedLaneCard(row, sources.attempts, reportedDone, now));
	}
	for (const row of sources.backlog) {
		if (!representedItems.has(row.id)) cards.push(backlogCard(row, now));
	}
	const displayed = ["moving", "waiting", "blocked", "done", "backlog"].flatMap(
		(column) => cards.filter((card) => card.column === column).slice(0, 60),
	);
	return {
		cards: displayed.map(formatAttentionCard),
		projects: sources.projects.map((project) => {
			const lanes = cards.filter((c) => c.projectId === project.id);
			const lastAttentionAt =
				[project.lastAttentionAt, ...lanes.map((c) => c.heartbeatAt)]
					.filter((at): at is string => !!at)
					.sort()
					.at(-1) ?? null;
			return {
				...project,
				lastAttentionAt,
				active: Math.max(
					project.active,
					lanes.filter((c) => c.column === "moving" || c.column === "waiting")
						.length,
				),
				recent: Math.max(
					project.recent,
					lanes.filter(
						(c) =>
							Date.parse(c.heartbeatAt ?? "") >= now.getTime() - 86_400_000,
					).length,
				),
			};
		}),
		truncated:
			sources.truncated ||
			requests.length >= 200 ||
			cards.length > displayed.length,
		unfiled: requests
			.filter(
				(row) => !row.projectId && !["done", "cancelled"].includes(row.status),
			)
			.map((row) => ({
				id: row.id,
				harness: row.harness,
				sessionKey: row.sessionKey,
				repository: row.repository,
				projectId: row.projectId,
				kind: row.kind,
				text: row.text,
				status: row.status,
				evidence: row.evidence,
				sourceAt: row.sourceAt,
				statusChangedAt: row.statusChangedAt,
			})),
	};
}
