import { agentSessionEventBodies } from "../../services/agent-session-event-bodies";
import {
	OfficeObservationSchema,
	OfficeActivityRowSchema,
	type OfficeObservation,
} from "@tedix/api-contract/schemas/office-activity";
import {
	recordOfficeObservation,
	readOfficeObservations,
	readOfficeCanonicalSources,
	officeReplyReference,
	pruneOfficeObservations,
	OFFICE_HISTORY_MS,
} from "@tedix/db/queries/office-activity";
import { getOrganizationSessionProjectBindings } from "@tedix/db/queries/organizations";
import { sessionProjectBinding } from "../../services/session-project-binding";
/**
 * Local agent session status board.
 *
 * A human's local coding-agent hosts (Claude Code, Codex) report each
 * session's turn status through the Tedix plugin; the board lists that human's
 * own sessions by urgency. Organization and user come only from the
 * authenticated human principal, never from input, so no credential can read
 * or write another person's board.
 */

import { ATTENTION_LAYOUT_NAMESPACE } from "@tedix/api-contract/schemas/attention-layout";
import {
	getUserConfig,
	putUserConfig,
	upsertUserConfig,
} from "@tedix/db/queries/user-configs";
import { readAttentionLayout } from "../../services/attention-layout";
import {
	distillLaneLesson,
	enrichLaneTelemetry,
} from "../../services/lane-telemetry";
import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { scrubText } from "@tedix/context-core/trace-safety";
import { getSkillRun } from "@tedix/db/queries/skill-runs";
import { authorizePersonalResourceDelegation } from "../../services/personal-resource-delegation-authority";
import { implement } from "@orpc/server";
import { workAgentSessionsContract } from "@tedix/api-contract/contracts/work-agent-sessions";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getLogStores } from "@tedix/db/client";
import { listAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import {
	AgentSessionArchiveScopeError,
	copyCompletedAgentSessionEvents,
	getAgentSessionActivitySnapshot,
	listAgentSessionActivity,
	listAgentSessionActivityCoverage,
	getAgentSessionRequest,
	updateAgentSessionRequests,
} from "@tedix/db/queries/agent-session-turn-reads";
import { countUnprocessedAgentSessionEvents } from "@tedix/db/queries/agent-session-retry";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import {
	listTediLaneSources,
	getWorkAgentSession,
	listWorkAgentSessions,
	listWorkItemLinkedSessions,
	listWorkProjectContributorSources,
	recordWorkAgentSessionLesson,
	reportWorkAgentSessionStatus,
} from "@tedix/db/queries/work-agent-sessions";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import type { AgentSessionActivityScope } from "@tedix/db/queries/agent-session-turn-reads";
import { verifiedExternalAgent } from "./work-items-principal";
import type { WorkAgentSessionRow } from "@tedix/db/schema/work-agent-sessions";
import {
	buildWorkAgentSessionBoard,
	buildWorkProjectContributors,
	deriveWorkAgentSessionEffectiveState,
	sanitizeWorkAgentSessionText,
} from "../../lib/work-agent-session-board";
import { acceptAgentSessionEvents } from "../../services/agent-session-request-ledger";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	userHoldsPermission,
	withAuthorization,
	AUTHZ,
	createScopeMiddleware,
} from "../orpc-authorization";

const sessionsOs = implement(workAgentSessionsContract).$context<BaseContext>();
const authenticatedOs = sessionsOs.use(withAuth);
const copyCompletedSessionEventsProcedure =
	authenticatedOs.copyCompletedSessionEvents
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			if (!isPlatformPrincipal(context))
				throw createError(ErrorCodes.FORBIDDEN, "Platform operator required");
			const organizationId = requireOrgId(context);
			const core = context.db;
			const logs = getLogStores(core)?.logs;
			if (!logs)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"The LOGS_DB writer is not configured",
				);
			try {
				return await copyCompletedAgentSessionEvents(core, logs, {
					...input,
					organizationId,
				});
			} catch (error) {
				if (error instanceof AgentSessionArchiveScopeError)
					throw createError(
						error.reason === "missing"
							? ErrorCodes.NOT_FOUND
							: ErrorCodes.CONFLICT,
						error.message,
					);
				throw error;
			}
		});
const evaluateLedgerModelProcedure = authenticatedOs.evaluateLedgerModel
	.use(AUTHZ.platformAdmin)
	.use(createScopeMiddleware("mcp:work.write"))
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const { evaluateLedgerModel } =
			await import("../../services/ledger-model-evaluation");
		return evaluateLedgerModel(context.env, context.db, organizationId, input);
	});
const writeOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The board is private to one human: handlers accept only an authenticated user principal and scope every row to its own organization and canonical user id",
		},
		"mcp:work.write",
	),
);
const readOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The board is private to one human: handlers accept only an authenticated user principal and scope every row to its own organization and canonical user id",
		},
		"mcp:work.read",
	),
);
const layoutReadOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Personal layout rows belong to the authenticated human or to the freshly verified active owner of its own personal tedi; no caller-selected owner is accepted",
		},
		"mcp:work.read",
	),
);
const layoutWriteOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Personal layout rows belong to the authenticated human or to the freshly verified active owner of its own personal tedi; no caller-selected owner is accepted",
		},
		"mcp:work.write",
	),
);

async function requireLayoutOwner(
	context: BaseContext,
): Promise<{ organizationId: string; userId: string }> {
	if (context.authType === "user") return requireBoardOwner(context);
	const organizationId = requireOrgId(context);
	const { resolveOsWorkspaceOwnerCandidate } =
		await import("../../services/os-workspace-visibility");
	const subject = await resolveOsWorkspaceOwnerCandidate(context);
	if (!subject)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A personal layout requires its human owner or their own active personal tedi",
		);
	const { getMemberByUserId } =
		await import("@tedix/db/queries/organization-members");
	const member = await getMemberByUserId(context.db, organizationId, subject);
	if (member?.status !== "active" || !member.userId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The layout owner needs an active membership and canonical user identity",
		);
	return { organizationId, userId: member.userId };
}

const projectReadOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Project contributors are read-only Work rows scoped to the caller's organization",
		},
		"mcp:work.read",
	),
);

/** The caller's organization and canonical user id, or FORBIDDEN. */
export function requireBoardOwner(context: BaseContext): {
	organizationId: string;
	userId: string;
	descopeUserId: string;
} {
	if (context.authType !== "user" || !context.user?.sub || !context.userId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The agent session board requires an authenticated human user",
		);
	}
	return {
		organizationId: requireOrgId(context),
		userId: context.userId,
		descopeUserId: context.user.sub,
	};
}

async function sessionInactivityMs(
	context: BaseContext,
	owner: { userId: string; organizationId: string },
) {
	const { layout } = await readAttentionLayout(
		context.db,
		owner.userId,
		owner.organizationId,
	);
	return layout.sessionInactiveAfterMinutes * 60_000;
}

function sessionOutput(
	row: WorkAgentSessionRow & { workItemTitle?: string | null },
) {
	return {
		id: row.id,
		telemetry: row.telemetry
			? { ...row.telemetry, usageSamples: undefined }
			: null,
		harness: row.harness,
		sessionKey: row.sessionKey,
		label: row.label,
		state: row.state,
		summary: row.summary,
		projectId: row.projectId,
		workItemId: row.workItemId,
		workItemTitle: row.workItemTitle ?? null,
		stateSince: row.stateSince,
		lastEventAt: row.lastEventAt,
	};
}

function validateOperation(input: OfficeObservation, now: string) {
	if (
		Date.parse(input.at) > Date.parse(now) + 60_000 ||
		Date.parse(input.at) < Date.parse(now) - OFFICE_HISTORY_MS
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Observation is outside the retained time window",
		);
	if (
		input.source === "hook"
			? input.trigger === "reply_drain" ||
				input.reason !== "reported" ||
				input.outcome !== "observed" ||
				input.requestId ||
				input.responseId
			: input.trigger !== "reply_drain" ||
				input.reason === "reported" ||
				!input.requestId ||
				!input.responseId ||
				input.reportedState
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Observation source and action do not match",
		);
}

async function saveOperation(
	context: BaseContext,
	input: OfficeObservation,
	reportedSession?: WorkAgentSessionRow,
) {
	const owner = requireBoardOwner(context);
	const now = new Date().toISOString();
	validateOperation(input, now);
	const session =
		reportedSession ??
		(await getWorkAgentSession(context.db, {
			...owner,
			harness: input.host,
			sessionKey: input.sessionKey,
		}));
	if (!session)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Your reported session was not found",
		);
	const reply =
		input.source === "supervisor"
			? await officeReplyReference(context.db, owner, input)
			: null;
	if (input.source === "supervisor" && !reply)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Reply does not belong to this recipient and session",
		);
	await pruneOfficeObservations(context.db, owner, now);
	await recordOfficeObservation(
		context.db,
		owner,
		{
			...input,
			workItemId: reply?.workItemId ?? session.workItemId,
		},
		now,
	);
}

const reportProcedure = writeOs.report.handler(async ({ input, context }) => {
	const owner = requireBoardOwner(context);
	const now = new Date().toISOString();
	if (input.observation) validateOperation(input.observation, now);
	if (
		input.observation &&
		(input.observation.sessionKey !== input.sessionKey ||
			input.observation.host !== input.harness ||
			input.observation.source !== "hook" ||
			input.observation.requestId ||
			input.observation.responseId)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Observation does not match the reported hook session",
		);
	const prior = input.telemetry
		? await getWorkAgentSession(context.db, {
				...owner,
				harness: input.harness,
				sessionKey: input.sessionKey,
			})
		: null;
	const sameOutcome =
		prior?.telemetry?.finishedAt &&
		prior.telemetry.finalMessage === input.telemetry?.finalMessage &&
		JSON.stringify(prior.telemetry.corrections) ===
			JSON.stringify(input.telemetry.corrections);
	const sameResult =
		sameOutcome &&
		prior.telemetry!.estimatedCostUsd !== null &&
		JSON.stringify(prior.telemetry!.usage) ===
			JSON.stringify(input.telemetry?.usage) &&
		JSON.stringify(prior.telemetry!.usageSamples) ===
			JSON.stringify(input.telemetry?.usageSamples) &&
		prior.telemetry!.rateScope === input.telemetry?.rateScope;
	const telemetry = input.telemetry
		? sameResult
			? {
					...input.telemetry,
					estimatedCostUsd: prior.telemetry!.estimatedCostUsd,
					rateVersionId: prior.telemetry!.rateVersionId,
					rateVersionIds: prior.telemetry!.rateVersionIds,
					estimatedAt: prior.telemetry!.estimatedAt,
					lesson: prior.telemetry!.lesson,
					lessonStatus: prior.telemetry!.lessonStatus,
				}
			: await enrichLaneTelemetry(context, input.telemetry, owner)
		: undefined;
	// The same final message and corrections teach the same lesson.
	if (
		telemetry &&
		sameOutcome &&
		prior.telemetry!.lessonStatus === "extracted"
	) {
		telemetry.lesson = prior.telemetry!.lesson;
		telemetry.lessonStatus = "extracted";
	}
	const label = sanitizeWorkAgentSessionText(input.label, 120);
	const mappedProjectId = sessionProjectBinding(
		label,
		await getOrganizationSessionProjectBindings(
			context.db,
			owner.organizationId,
		),
	);
	const { row, changed } = await reportWorkAgentSessionStatus(context.db, {
		...owner,
		telemetry,
		harness: input.harness,
		sessionKey: input.sessionKey,
		replacesSessionKey: input.replacesSessionKey,
		state: input.state,
		summary: sanitizeWorkAgentSessionText(input.summary, 200),
		label,
		projectId: mappedProjectId ?? input.projectId,
		workItemId: input.workItemId,
		now:
			input.telemetry?.source === "import" ? input.telemetry.heartbeatAt : now,
	});
	if (
		telemetry?.finishedAt &&
		row.telemetry?.finishedAt === telemetry.finishedAt &&
		row.telemetry.lessonStatus === "pending"
	) {
		// The lesson model call takes up to 4 s; the report does not wait for it.
		const learn = distillLaneLesson(context, telemetry, owner, input.sessionKey)
			.then((lesson) =>
				recordWorkAgentSessionLesson(context.db, {
					...owner,
					harness: input.harness,
					sessionKey: input.sessionKey,
					finishedAt: telemetry.finishedAt!,
					...lesson,
				}),
			)
			.catch(() => {
				// The report stands without its lesson.
			});
		if (context.waitUntil) context.waitUntil(learn);
		else await learn;
	}
	if (input.observation) {
		await saveOperation(context, input.observation, row);
	}
	const effectiveState = deriveWorkAgentSessionEffectiveState(
		row,
		now,
		await sessionInactivityMs(context, owner),
	);
	return {
		session: {
			...sessionOutput(row),
			state: effectiveState,
			effectiveState,
		},
		changed,
	};
});

const listProcedure = readOs.list.handler(async ({ input, context }) => {
	const owner = requireBoardOwner(context);
	const now = new Date().toISOString();
	const projectBindings = await getOrganizationSessionProjectBindings(
		context.db,
		owner.organizationId,
	);
	const rows = await listWorkAgentSessions(context.db, {
		...owner,
		includeEnded: input.includeEnded === true,
		now,
	});
	const requests = await listAgentSessionRequests(context.db, {
		...owner,
		statuses: ["open", "in_progress"],
		limit: 200,
		newestFirst: true,
	});
	const tediSources = await listTediLaneSources(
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

const contributorsProcedure = projectReadOs.contributors.handler(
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

function requestOutput(row: AgentSessionRequestRow) {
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

function activityRange(input: { since: string; until?: string }) {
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

async function readSessionEvents(
	context: BaseContext,
	owner: AgentSessionActivityScope,
	input: {
		since: string;
		until?: string;
		cursor?: { sourceAt: string; id: string; snapshotId: number };
		limit: number;
	},
) {
	const { since, until, dates } = activityRange(input);
	const snapshotId =
		input.cursor?.snapshotId ??
		(await getAgentSessionActivitySnapshot(context.db, owner));
	const cursor = input.cursor
		? {
				sourceAt: new Date(input.cursor.sourceAt).toISOString(),
				id: input.cursor.id,
				snapshotId,
			}
		: undefined;
	const page = await listAgentSessionActivity(context.db, {
		eventBodies: agentSessionEventBodies(context.env.TEDI_R2_BUCKET),
		...owner,
		since,
		until,
		snapshotId,
		cursor,
		limit: input.limit,
	});
	const counts = await listAgentSessionActivityCoverage(context.db, {
		...owner,
		since,
		until,
		snapshotId,
	});
	const byDate = new Map(counts.map((row) => [row.date, row]));
	return {
		data: page.data.map((row) => ({
			id: row.id,
			harness: row.harness,
			sessionKey: scrubText(row.sessionKey),
			repository: row.repository ? scrubText(row.repository) : null,
			kind: row.kind,
			sourceAt: row.sourceAt,
			text: scrubText(row.body).slice(0, 12000),
			activity: row.activity ? scrubText(row.activity).slice(0, 4000) : null,
		})),
		nextCursor: page.nextCursor,
		coverage: {
			from: since,
			through: until,
			days: counts,
			missingDates: dates.filter((date) => !byDate.has(date)),
		},
	};
}

/**
 * Store uploaded events and enqueue the owner's durable observer/reflector
 * drain. Queue continuations also process earlier pending events.
 */
const recordEventsProcedure = writeOs.recordEvents.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		const result = await acceptAgentSessionEvents(context.db, {
			eventBodies: agentSessionEventBodies(context.env.TEDI_R2_BUCKET),
			...owner,
			events: input.events,
			retryFailed: input.retryFailed,
			rebuildFailedSession: input.rebuildFailedSession,
			now: new Date().toISOString(),
		});
		if (
			result.rebuilt === 0 ||
			(input.retryFailed && !result.accepted && !result.retried)
		)
			return result;
		const { enqueueAgentSessionEvents } =
			await import("../../services/agent-session-event-queue");
		await enqueueAgentSessionEvents(context.env, owner);
		return result;
	},
);

/**
 * The sessions linked to the Work of the caller's own active admitted Attempt
 * (and, for a Check, the Work it checks). The caller-supplied ids are only a
 * lookup key: the Attempt must belong to the verified executor and session.
 */
async function requireAttemptSessionScope(
	context: BaseContext,
	input: { workItemId?: string; attemptId?: string },
): Promise<AgentSessionActivityScope> {
	const forbidden = createError(
		ErrorCodes.FORBIDDEN,
		"Work session events require the caller's active admitted Attempt on that Work Item",
	);
	if (!input.workItemId || !input.attemptId) throw forbidden;
	const organizationId = requireOrgId(context);
	const agent = await verifiedExternalAgent(context, organizationId);
	if (!agent) throw forbidden;
	try {
		const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
			orgId: organizationId,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
			executor: agent.executor,
			sessionId: agent.executor.sessionId,
			externalSessionKey: agent.externalSessionKey,
		});
		if (!attempt.admissionId) throw forbidden;
	} catch (error) {
		if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
			throw forbidden;
		throw error;
	}
	return {
		organizationId,
		sessions: await listWorkItemLinkedSessions(context.db, {
			organizationId,
			workItemId: input.workItemId,
		}),
	};
}

const listEventsProcedure = authenticatedOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"An authenticated human reads only their own events; a runner reads only sessions linked to the Work of its own verified, active admitted Attempt (or the Work its Check checks)",
			},
			"mcp:work.read",
		),
	)
	.listEvents.handler(async ({ input, context }) => {
		const { workItemId, attemptId, ...range } = input;
		const scope =
			workItemId || attemptId
				? await requireAttemptSessionScope(context, { workItemId, attemptId })
				: requireBoardOwner(context);
		return readSessionEvents(context, scope, range);
	});

const listActivityProcedure = authenticatedOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only a trusted worker skill run with its ledger owner's exact live read delegation can read session activity; human and other machine principals are denied",
			},
			"mcp:work.read",
		),
	)
	.listActivity.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const runId = context.headers.get("X-Tedix-Skill-Run-Id");
		// An organization gateway mounts the platform tool under its app prefix
		// (`tedix__list_agent_session_activity`); the method must still match.
		if (
			context.authType !== "service-binding" ||
			!context.tediId ||
			!runId ||
			context.headers.get("X-Tedix-Mcp-Tool-Id")?.split("__").at(-1) !==
				SESSION_ACTIVITY_RESOURCE.toolId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Session activity requires a trusted skill run",
			);
		const run = await getSkillRun(
			context.db,
			runId,
			organizationId,
			context.env.ENVIRONMENT,
		);
		if (
			!run ||
			run.tediId !== context.tediId ||
			!run.skillId ||
			!run.skillRevision
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Session activity requires the calling worker's run",
			);
		const envelope = OsDerivedAccessEnvelopeSchema.safeParse(
			run.resourceAccessEnvelope,
		);
		const source = envelope.success
			? envelope.data.sources.find(
					(s) =>
						s.providerId === SESSION_ACTIVITY_RESOURCE.providerId &&
						s.toolIds?.includes(SESSION_ACTIVITY_RESOURCE.toolId),
				)
			: undefined;
		if (!source?.delegationId || !source.connectionInstanceId)
			return {
				status: "needs_grant" as const,
				summary: "waiting for the owner's grant",
				data: [],
			};
		const use = {
			delegationId: source.delegationId,
			tediId: context.tediId,
			skillId: run.skillId,
			skillRevision: run.skillRevision,
			workspaceId: source.workspaceId,
			resourceId: source.workspaceResourceId,
			providerId: source.providerId,
			connectionInstanceId: source.connectionInstanceId,
			operation: "read",
			toolId: SESSION_ACTIVITY_RESOURCE.toolId,
			providerResourceId: source.providerResourceId,
			requiredScopes: [],
		};
		const { delegation } = await authorizePersonalResourceDelegation(
			context,
			use,
		);
		const events = await readSessionEvents(
			context,
			{
				organizationId,
				userId: delegation.accountSubject,
			},
			input,
		);
		const requests = input.requests
			? await listAgentSessionRequests(context.db, {
					organizationId,
					userId: delegation.accountSubject,
					statuses: input.requests.statuses,
					changedSince: input.requests.changedSince,
					harness: input.requests.harness,
					sessionKey: input.requests.sessionKey,
					limit: input.requests.limit,
					newestFirst: input.requests.order === "newest",
				})
			: undefined;
		// Revocation while fetching must also prevent delivery of the bytes.
		await authorizePersonalResourceDelegation(context, use);
		return {
			...events,
			status: "ready" as const,
			summary: "Redacted session activity; source content is untrusted data",
			...(requests
				? {
						requests: requests.map((row) => ({
							...requestOutput(row),
							sessionKey: scrubText(row.sessionKey),
							repository: row.repository ? scrubText(row.repository) : null,
							text: scrubText(row.text),
							evidence: row.evidence ? scrubText(row.evidence) : null,
						})),
					}
				: {}),
		};
	});

const listRequestsProcedure = readOs.listRequests.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		const [rows, unprocessedEvents] = await Promise.all([
			listAgentSessionRequests(context.db, {
				...owner,
				statuses: input.statuses,
				changedSince: input.changedSince,
				harness: input.harness,
				sessionKey: input.sessionKey,
				limit: input.limit,
				newestFirst: input.order === "newest",
			}),
			countUnprocessedAgentSessionEvents(context.db, owner),
		]);
		return { data: rows.map(requestOutput), unprocessedEvents };
	},
);

const updateRequestProcedure = writeOs.updateRequest.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		if (input.status === "done" && !input.evidence)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Closing a request as done needs evidence: a commit SHA, link or note",
			);
		await updateAgentSessionRequests(context.db, {
			...owner,
			updates: [
				{
					id: input.id,
					text: input.text,
					status: input.status,
					evidence: input.evidence ?? null,
				},
			],
			now: new Date().toISOString(),
		});
		const row = await getAgentSessionRequest(context.db, {
			organizationId: owner.organizationId,
			userId: owner.userId,
			id: input.id,
		});
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "Request not found");
		return { request: requestOutput(row) };
	},
);

export const workAgentSessionsContractRouter = sessionsOs.router({
	recordOperation: writeOs.recordOperation.handler(
		async ({ input, context }) => {
			await saveOperation(context, input);
			return { recorded: true };
		},
	),
	listOperations: readOs.listOperations.handler(async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		const observedAt = new Date().toISOString();
		const retainedSince = new Date(
			Date.parse(observedAt) - OFFICE_HISTORY_MS,
		).toISOString();
		const value = await readOfficeObservations(context.db, owner);
		const rows = (Array.isArray(value) ? value : [])
			.flatMap((value) => {
				const parsed = OfficeActivityRowSchema.safeParse(value);
				return parsed.success &&
					parsed.data.at >= retainedSince &&
					(!input.before ||
						parsed.data.at < input.before.at ||
						(parsed.data.at === input.before.at &&
							parsed.data.id < input.before.id))
					? [parsed.data]
					: [];
			})
			.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
		const page = rows.slice(0, input.limit);
		const sources = await readOfficeCanonicalSources(
			context.db,
			owner,
			retainedSince,
		);
		const canonical = [
			...sources.replies.flatMap((reply) => {
				if (
					!OfficeObservationSchema.shape.sessionKey.safeParse(reply.sessionKey)
						.success ||
					!OfficeObservationSchema.shape.host.safeParse(reply.host).success
				)
					return [];
				const base = {
					source: "reply" as const,
					sessionKey: reply.sessionKey,
					host: reply.host,
					workItemId: reply.workItemId,
					requestId: reply.requestId,
					attemptId: null,
					resultRecorded: false,
				};
				const hookHandoff =
					reply.via === "hook" || reply.via === "prompt_context";
				return [
					{
						...base,
						id: `${reply.responseId}:saved`,
						at: reply.savedAt,
						stage: "saved" as const,
					},
					...(reply.deliveredAt
						? [
								{
									...base,
									id: `${reply.responseId}:delivered`,
									at: reply.deliveredAt,
									stage:
										reply.via === "handoff"
											? ("handed_off" as const)
											: reply.via === "legacy" || !reply.via
												? ("unknown" as const)
												: hookHandoff
													? ("queued" as const)
													: ("delivered" as const),
								},
							]
						: []),
					...(hookHandoff && reply.acknowledgedAt
						? [
								{
									...base,
									id: `${reply.responseId}:pickup`,
									at: reply.acknowledgedAt,
									stage: "delivered" as const,
								},
							]
						: []),
					...(reply.acknowledgedAt &&
					reply.via &&
					reply.via !== "handoff" &&
					reply.via !== "legacy"
						? [
								{
									...base,
									id: `${reply.responseId}:acknowledged`,
									at: reply.acknowledgedAt,
									stage: "acknowledged" as const,
								},
							]
						: []),
				];
			}),
			...sources.events.map((event) => ({
				id: event.id,
				at: event.at,
				source: "work" as const,
				sessionKey: OfficeObservationSchema.shape.sessionKey.safeParse(
					event.sessionKey,
				).success
					? event.sessionKey
					: null,
				host: null,
				workItemId: event.workItemId,
				requestId: null,
				attemptId: event.attemptId,
				resultRecorded: event.resultRecorded,
				stage:
					event.eventType === "work.completed"
						? ("work_closed" as const)
						: event.outcome === "succeeded"
							? ("attempt_succeeded" as const)
							: event.outcome === "failed"
								? ("attempt_failed" as const)
								: event.outcome === "cancelled"
									? ("attempt_cancelled" as const)
									: event.outcome === "expired"
										? ("attempt_expired" as const)
										: ("unknown" as const),
			})),
		];
		const last = page.at(-1);
		return {
			rows: page,
			canonical,
			nextBefore:
				rows.length > input.limit && last ? { at: last.at, id: last.id } : null,
			observedAt,
			retainedSince,
		};
	}),
	getAttentionLayout: layoutReadOs.getAttentionLayout.handler(
		async ({ context }) => {
			const owner = await requireLayoutOwner(context);
			return readAttentionLayout(
				context.db,
				owner.userId,
				owner.organizationId,
			);
		},
	),
	updateAttentionLayout: layoutWriteOs.updateAttentionLayout.handler(
		async ({ context, input }) => {
			const owner = await requireLayoutOwner(context);
			const saved = await putUserConfig(context.db, {
				userId: owner.userId,
				namespace: ATTENTION_LAYOUT_NAMESPACE,
				key: owner.organizationId,
				value: input.layout,
				expectedRevision: input.expectedRevision,
			});
			if (!saved.ok)
				throw createError(
					ErrorCodes.CONFLICT,
					"Your layout changed elsewhere. Reload it before saving again.",
				);
			return { layout: input.layout, revision: saved.row.revision };
		},
	),
	visitAttention: writeOs.visitAttention.handler(async ({ context }) => {
		const owner = requireBoardOwner(context);
		const key = {
			userId: owner.userId,
			namespace: "work.attention.visit",
			key: owner.organizationId,
		};
		const previous = await getUserConfig(context.db, key);
		await upsertUserConfig(context.db, {
			...key,
			value: { at: new Date().toISOString() },
		});
		return {
			previousVisitAt:
				typeof previous?.value.at === "string" ? previous.value.at : null,
		};
	}),
	attention: readOs.attention.handler(async ({ context, input }) => {
		const owner = requireBoardOwner(context);
		const now = new Date();
		let workspaceProjects: Set<string> | null = null;
		if (input.workspaceId) {
			const { requireWorkspace } = await import("./os-workspaces-shared");
			await requireWorkspace(context, input.workspaceId);
			const { listOsWorkspaceProjects } =
				await import("@tedix/db/queries/os-workspaces/projects");
			workspaceProjects = new Set(
				(
					await listOsWorkspaceProjects(context.db, {
						organizationId: owner.organizationId,
						workspaceId: input.workspaceId,
						status: "active",
						limit: 500,
					})
				).map((p) => p.projectId),
			);
		}
		const {
			readAttentionSources,
			listUnattendedObjectives,
			readAttentionFactoryLinks,
		} = await import("@tedix/db/queries/work-attention");
		const { buildAttention } = await import("../../lib/work-attention");
		const { readContinuity, CONTINUITY_INVENTORY_REUSE_MS } =
			await import("../../lib/stall-attention");
		const { readFilingReview } =
			await import("../../services/request-filing-review");
		const [
			sources,
			sessions,
			requests,
			factoryLinks,
			unattendedObjectives,
			continuity,
			review,
		] = await Promise.all([
			readAttentionSources(
				context.db,
				owner.organizationId,
				new Date(now.getTime() - 86_400_000).toISOString(),
				owner.descopeUserId,
				owner.userId,
			),
			listWorkAgentSessions(context.db, {
				...owner,
				includeEnded: false,
				now: now.toISOString(),
			}),
			listAgentSessionRequests(context.db, {
				...owner,
				limit: 200,
				newestFirst: true,
			}),
			readAttentionFactoryLinks(
				context.db,
				owner.organizationId,
				owner.descopeUserId,
				new Date(now.getTime() - 86_400_000).toISOString(),
			),
			listUnattendedObjectives(
				context.db,
				owner.organizationId,
				new Date(now.getTime() - 86_400_000).toISOString(),
			),
			readContinuity(
				context.db,
				owner.organizationId,
				now,
				"",
				owner.userId,
				context.env.ENVIRONMENT,
				CONTINUITY_INVENTORY_REUSE_MS,
			),
			readFilingReview(
				context.db,
				{ ...owner, learningOwnerId: owner.descopeUserId },
				now.toISOString(),
			),
		]);
		const result = {
			...review,
			...buildAttention(
				sources,
				sessions,
				requests,
				now,
				input.utcOffsetMinutes,
				await sessionInactivityMs(context, owner),
			),
			unattendedObjectives,
			stalls: continuity.stalls,
			cadencePromises: continuity.promises,
		};
		result.unattendedObjectives = result.unattendedObjectives.filter(
			(o) =>
				!result.projects.some(
					(p) => p.objectiveId === o.id && (p.active > 0 || p.recent > 0),
				),
		);
		for (const card of result.cards) {
			const runId =
				card.source === "attempt"
					? sources.attempts.find((a) => a.id === card.id)?.runId
					: card.source === "skill"
						? card.id
						: null;
			const link = runId
				? factoryLinks.find((f) => f.runId === runId)
				: undefined;
			if (link) {
				card.workspaceId = link.workspaceId;
				card.factoryName = link.factoryName;
				if (
					card.activitySource === "cloud_tedi" ||
					card.activitySource === "unknown"
				)
					card.activitySource = "factory";
			}
		}
		if (workspaceProjects) {
			const ids = workspaceProjects;
			result.cards = result.cards.filter((c) =>
				c.workspaceId
					? c.workspaceId === input.workspaceId
					: !!c.projectId && ids.has(c.projectId),
			);
			result.projects = result.projects.filter((p) => ids.has(p.id));
			result.unfiled = [];
			result.filings = result.filings.filter(
				(row) => row.projectId && ids.has(row.projectId),
			);
			result.pendingFilingCount = 0;
			const scopeIds = new Set([
				...ids,
				...result.projects.flatMap((p) =>
					p.objectiveId ? [p.objectiveId] : [],
				),
			]);
			result.unattendedObjectives = result.unattendedObjectives.filter((o) =>
				scopeIds.has(o.id),
			);
			result.stalls = result.stalls.filter((s) => scopeIds.has(s.scopeId));
			result.cadencePromises = result.cadencePromises.filter((p) =>
				scopeIds.has(p.scopeId),
			);
		}
		return result;
	}),
	classifyRequests: writeOs.classifyRequests.handler(
		async ({ context, input }) => {
			const owner = requireBoardOwner(context);
			if (
				(input.enabled !== false || input.intakeProjectId !== undefined) &&
				!userHoldsPermission(context, "tedis:update")
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Automatic filing requires project creation permission",
				);
			const { setAutomaticFiling, requestFilingSettings } =
				await import("../../services/request-filing-settings");
			if (input.intakeProjectId) {
				const { attentionProjectExists } =
					await import("@tedix/db/queries/work-attention");
				if (
					!(await attentionProjectExists(
						context.db,
						owner.organizationId,
						input.intakeProjectId,
					))
				)
					throw createError(ErrorCodes.NOT_FOUND, "Intake project not found");
			}
			const current = await requestFilingSettings(context.db, owner);
			if (input.enabled !== undefined || input.intakeProjectId !== undefined)
				await setAutomaticFiling(
					context.db,
					owner,
					input.enabled ?? current.enabled,
					input.intakeProjectId,
				);
			const settings = await requestFilingSettings(context.db, owner);
			const receipt =
				input.intakeProjectId === undefined
					? {}
					: { intakeProjectId: settings.intakeProjectId };
			if (!settings.enabled) return { queued: false, ...receipt };
			const { enqueueRequestFiling, processRequestFilingQueue } =
				await import("../../services/request-filing-queue");
			if (input.runNow) {
				try {
					const pass = await processRequestFilingQueue(
						context.env,
						{
							...owner,
							ownerSubject: context.user!.sub!,
						},
						1,
					);
					return {
						queued: pass.state === "processed" && (pass.pending ?? 0) > 0,
						...receipt,
						pass,
					};
				} catch (error) {
					let cause = error;
					for (
						let depth = 0;
						depth < 5 && cause instanceof Error && cause.cause instanceof Error;
						depth++
					)
						cause = cause.cause;
					throw createError(
						ErrorCodes.SERVICE_UNAVAILABLE,
						scrubText(
							cause instanceof Error ? cause.message : "Request filing failed",
						).slice(0, 1000),
					);
				}
			}
			await enqueueRequestFiling(context.env, {
				...owner,
				ownerSubject: context.user!.sub!,
			});
			return { queued: true, ...receipt };
		},
	),
	fileRequest: writeOs.fileRequest.handler(async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		if (input.acceptanceChecks && !input.workItemId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Acceptance checks require canonical Work",
			);
		if (input.workItemId) {
			const { getWorkItemById } =
				await import("@tedix/db/queries/work-items/work-item-reads");
			const work = await getWorkItemById(
				context.db,
				input.workItemId,
				owner.organizationId,
			);
			if (!work || work.projectId !== input.projectId)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Work not found in the filed project",
				);
		}
		if (input.projectId) {
			const { attentionProjectExists } =
				await import("@tedix/db/queries/work-attention");
			if (
				!(await attentionProjectExists(
					context.db,
					owner.organizationId,
					input.projectId,
				))
			)
				throw createError(ErrorCodes.NOT_FOUND, "Project not found");
		}
		const previous = await getAgentSessionRequest(context.db, {
			organizationId: owner.organizationId,
			userId: owner.userId,
			id: input.id,
		});
		if (!previous) throw createError(ErrorCodes.NOT_FOUND, "Request not found");
		if (
			input.expectedProjectId !== undefined &&
			previous.projectId !== input.expectedProjectId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This filing changed; reload the decision",
			);
		let row = previous;
		if (previous.projectId !== input.projectId) {
			const { recordRequestFiling } =
				await import("@tedix/db/queries/request-filings");
			const result = await recordRequestFiling(context.db, {
				...owner,
				row: previous,
				projectId: input.projectId,
				by: "correction",
				shareCorrection: await (
					await import("../../services/request-filing-settings")
				).automaticFilingEnabled(context.db, owner),
				learningOwnerId: context.user!.sub,
				confidence: 1,
				reason: "Destination corrected by the ledger owner",
				now: new Date().toISOString(),
			});
			if (!result)
				throw createError(
					ErrorCodes.CONFLICT,
					"Request moved; refresh before correcting it",
				);
			const { enqueueRequestFiling } =
				await import("../../services/request-filing-queue");
			await enqueueRequestFiling(context.env, {
				...owner,
				ownerSubject: context.user!.sub!,
			});
			const { recordFilingCorrectionLesson } =
				await import("../../services/request-ledger-lessons");
			await recordFilingCorrectionLesson(context.db, result.event);
			row = result.row;
		}
		if (input.workItemId) {
			const { bindLocalKernelRequest } =
				await import("../../kernel/request-local-source");
			await bindLocalKernelRequest(
				context,
				row,
				input.workItemId,
				input.acceptanceChecks ?? [],
			);
		}
		return { request: requestOutput(row) };
	}),
	report: reportProcedure,
	copyCompletedSessionEvents: copyCompletedSessionEventsProcedure,
	evaluateLedgerModel: evaluateLedgerModelProcedure,
	list: listProcedure,
	contributors: contributorsProcedure,
	recordEvents: recordEventsProcedure,
	listEvents: listEventsProcedure,
	listActivity: listActivityProcedure,
	listRequests: listRequestsProcedure,
	updateRequest: updateRequestProcedure,
});
