import { getOrganizationSessionProjectBindings } from "@tedix/db/queries/organizations/policy";
import { sessionProjectBinding } from "../../services/session-project-binding";
import { listAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import {
	listTediLaneSources,
	listWorkAgentSessions,
	listWorkProjectContributorSources,
} from "@tedix/db/queries/work-agent-sessions";
import {
	buildWorkAgentSessionBoard,
	buildWorkProjectContributors,
} from "../../lib/work-agent-session-board";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import {
	projectReadOs,
	readOs,
	requireBoardOwner,
} from "./work-agent-session-layout";
import {
	sessionInactivityMs,
	sessionOutput,
} from "./work-agent-session-report";

export const listProcedure = readOs.list.handler(async ({ input, context }) => {
	const owner = requireBoardOwner(context);
	const now = new Date().toISOString();
	const projectBindings = await getOrganizationSessionProjectBindings(
		context.db,
		owner.organizationId,
	);
	const rows = await listWorkAgentSessions(context.db, {
		...owner,
		includeEnded: input.includeEnded === true,
		discovered: input.discovered,
		now,
	});
	const requests = await listAgentSessionRequests(context.db, {
		...owner,
		statuses: ["open", "in_progress"],
		limit: 200,
		newestFirst: true,
	});
	const tediSources = input.discovered
		? { attempts: [], costs: [], events: [] }
		: await listTediLaneSources(
				context.db,
				owner.organizationId,
				new Date(Date.parse(now) - 24 * 60 * 60 * 1000).toISOString(),
			);
	const tediLanes = tediSources.attempts.map((attempt) => {
		const calls = tediSources.costs.filter(
			(call) => call.runId === attempt.runId,
		);
		const events = tediSources.events.filter(
			(event) => event.runId === attempt.runId,
		);
		const tools: Record<string, number> = {};
		for (const event of events) {
			const name = event.payload?.toolName ?? event.payload?.name;
			if (typeof name === "string") tools[name] = (tools[name] ?? 0) + 1;
		}
		const models = [...new Set(calls.map((call) => call.model))];
		const providers = [
			...new Set(
				calls.flatMap((call) => (call.provider ? [call.provider] : [])),
			),
		];
		const usage = calls.length
			? {
					input: calls.reduce((n, c) => n + c.inputTokens, 0),
					cached: calls.reduce((n, c) => n + c.cacheReadTokens, 0),
					output: calls.reduce((n, c) => n + c.outputTokens, 0),
					reasoning: 0,
				}
			: null;
		const telemetry = {
			executor: "tedi" as const,
			model: models.length ? models.join(", ") : null,
			provider: providers.join(", ").slice(0, 80) || null,
			reasoningEffort: null,
			brief: attempt.brief ?? attempt.title,
			startedAt: attempt.startedAt,
			finishedAt: attempt.finishedAt,
			heartbeatAt: attempt.heartbeatAt,
			outcome:
				attempt.outcome === "succeeded"
					? ("succeeded" as const)
					: attempt.outcome === "failed"
						? ("failed" as const)
						: attempt.outcome
							? ("stopped" as const)
							: null,
			finalMessage: attempt.summary ?? "",
			tools,
			usage,
			shas: [],
			workItems: [attempt.workItemId],
			corrections: [],
			source: "runtime" as const,
			estimatedCostUsd:
				calls.length && calls.every((c) => c.estimatedCostUsd !== null)
					? calls.reduce((n, c) => n + c.estimatedCostUsd!, 0)
					: null,
			rateVersionId: null,
			lesson: null,
			lessonStatus: "unavailable" as const,
		};
		return {
			id: attempt.id,
			harness: "tedi" as const,
			sessionKey: attempt.id,
			label: attempt.title,
			state:
				attempt.outcome === "failed"
					? ("error" as const)
					: attempt.outcome
						? ("done" as const)
						: ("working" as const),
			summary: attempt.summary ?? "",
			projectId: attempt.projectId,
			workItemId: attempt.workItemId,
			workItemTitle: attempt.title,
			stateSince: attempt.finishedAt ?? attempt.startedAt,
			lastEventAt: attempt.heartbeatAt,
			telemetry,
		};
	});
	return buildWorkAgentSessionBoard(
		[
			...rows.map((row) => ({
				...sessionOutput(row),
				projectId:
					row.workItemProjectId ??
					sessionProjectBinding(row.label, projectBindings) ??
					row.projectId,
				brief:
					row.telemetry?.brief ||
					requests.find(
						(request) =>
							request.harness === row.harness &&
							request.sessionKey === row.sessionKey &&
							request.kind === "request",
					)?.text ||
					"",
			})),
			...tediLanes,
		],
		now,
		await sessionInactivityMs(context, owner),
	);
});

export const contributorsProcedure = projectReadOs.contributors.handler(
	async ({ input, context }) => {
		const { reports, attempts } = await listWorkProjectContributorSources(
			context.db,
			{ organizationId: requireOrgId(context), projectId: input.projectId },
		);
		return {
			contributors: buildWorkProjectContributors(
				reports,
				attempts,
				new Date().toISOString(),
				context.userId
					? await sessionInactivityMs(context, {
							userId: context.userId,
							organizationId: requireOrgId(context),
						})
					: undefined,
			),
		};
	},
);

export function requestOutput(row: AgentSessionRequestRow) {
	return {
		id: row.id,
		harness: row.harness,
		sessionKey: row.sessionKey,
		repository: row.repository,
		projectId: row.projectId ?? null,
		kind: row.kind,
		text: row.text,
		status: row.status,
		evidence: row.evidence,
		sourceAt: row.sourceAt,
		statusChangedAt: row.statusChangedAt,
	};
}

const MAX_ACTIVITY_DAYS = 31;

export function activityRange(input: { since: string; until?: string }) {
	const since = new Date(input.since).toISOString();
	const until = input.until
		? new Date(input.until).toISOString()
		: new Date().toISOString();
	if (until <= since)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Session activity until must be later than since",
		);
	const dates: string[] = [];
	const cursor = new Date(`${since.slice(0, 10)}T00:00:00.000Z`);
	const last = new Date(`${until.slice(0, 10)}T00:00:00.000Z`);
	while (cursor <= last) {
		dates.push(cursor.toISOString().slice(0, 10));
		if (dates.length > MAX_ACTIVITY_DAYS)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Session activity reads cover at most ${MAX_ACTIVITY_DAYS} UTC dates`,
			);
		cursor.setUTCDate(cursor.getUTCDate() + 1);
	}
	return { since, until, dates };
}
