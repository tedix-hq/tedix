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
import { getOrganizationSessionProjectBindings } from "@tedix/db/queries/organizations/policy";
import { scrubText } from "@tedix/context-core/trace-safety";
import { sessionProjectBinding } from "../../services/session-project-binding";
import { readAttentionLayout } from "../../services/attention-layout";
import {
	distillLaneLesson,
	enrichLaneTelemetry,
} from "../../services/lane-telemetry";
import {
	getWorkAgentSession,
	recordWorkAgentSessionLesson,
	reportWorkAgentSessionStatus,
} from "@tedix/db/queries/work-agent-sessions";
import type { WorkAgentSessionRow } from "@tedix/db/schema/work-agent-sessions";
import {
	deriveWorkAgentSessionEffectiveState,
	sanitizeWorkAgentSessionText,
} from "../../lib/work-agent-session-board";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	readOs,
	requireBoardOwner,
	writeOs,
} from "./work-agent-session-layout";

export async function sessionInactivityMs(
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

export function sessionOutput(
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

export const reportProcedure = writeOs.report.handler(
	async ({ input, context }) => {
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
				input.telemetry?.source === "import"
					? input.telemetry.heartbeatAt
					: now,
		});
		if (
			telemetry?.finishedAt &&
			row.telemetry?.finishedAt === telemetry.finishedAt &&
			row.telemetry.lessonStatus === "pending"
		) {
			// The lesson model call takes up to 4 s; the report does not wait for it.
			const learn = distillLaneLesson(
				context,
				telemetry,
				owner,
				input.sessionKey,
			)
				.then((lesson) =>
					recordWorkAgentSessionLesson(context.db, {
						...owner,
						harness: input.harness,
						sessionKey: input.sessionKey,
						finishedAt: telemetry.finishedAt!,
						...lesson,
					}),
				)
				.catch((error: unknown) => {
					// The report stands without its lesson.
					console.warn({
						component: "work-agent-session",
						event: "agent_session_lesson_failed",
						harness: input.harness,
						sessionKey: scrubText(input.sessionKey).slice(0, 80),
						errorClass: error instanceof Error ? error.name : typeof error,
					});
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
	},
);

export const recordOperationProcedure = writeOs.recordOperation.handler(
	async ({ input, context }) => {
		await saveOperation(context, input);
		return { recorded: true };
	},
);

export const listOperationsProcedure = readOs.listOperations.handler(
	async ({ input, context }) => {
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
	},
);
