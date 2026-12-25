import { getOrganizationSessionProjectBindings } from "@tedix/db/queries/organizations/policy";
import { scrubText } from "@tedix/context-core/trace-safety";
import { sessionProjectBinding } from "../../services/session-project-binding";
import {
	distillLaneLesson,
	enrichLaneTelemetry,
} from "../../services/lane-telemetry";
import {
	getWorkAgentSession,
	recordWorkAgentSessionLesson,
	reportWorkAgentSessionStatus,
} from "@tedix/db/queries/work-agent-sessions";
import {
	deriveWorkAgentSessionEffectiveState,
	sanitizeWorkAgentSessionText,
} from "../../lib/work-agent-session-board";
import {
	readOs,
	requireBoardOwner,
	writeOs,
} from "./work-agent-session-layout";
import {
	readOperations,
	saveOperation,
	sessionInactivityMs,
	sessionOutput,
	validateReportObservation,
} from "./work-agent-session-report-helpers";

export { sessionInactivityMs, sessionOutput };

export const reportProcedure = writeOs.report.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		const now = new Date().toISOString();
		validateReportObservation(input, now);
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
			machineName: input.machineName,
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
	({ input, context }) => readOperations(context, input),
);
