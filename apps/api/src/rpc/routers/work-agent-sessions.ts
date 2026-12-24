import { ATTENTION_LAYOUT_NAMESPACE } from "@tedix/api-contract/schemas/attention-layout";
import {
	getUserConfig,
	putUserConfig,
	upsertUserConfig,
} from "@tedix/db/queries/user-configs";
import { readAttentionLayout } from "../../services/attention-layout";
import { scrubText } from "@tedix/context-core/trace-safety";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getLogStores } from "@tedix/db/log-stores";
import { listAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import {
	AgentSessionArchiveScopeError,
	copyCompletedAgentSessionEvents,
	getAgentSessionRequest,
} from "@tedix/db/queries/agent-session-turn-reads";
import { listWorkAgentSessions } from "@tedix/db/queries/work-agent-sessions";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import {
	userHoldsPermission,
	AUTHZ,
	createScopeMiddleware,
} from "../orpc-authorization";
import {
	authenticatedOs,
	layoutReadOs,
	layoutWriteOs,
	readOs,
	requireBoardOwner,
	requireLayoutOwner,
	sessionsOs,
	writeOs,
} from "./work-agent-session-layout";
import {
	listOperationsProcedure,
	recordOperationProcedure,
	reportProcedure,
	sessionInactivityMs,
} from "./work-agent-session-report";
import { reconcileRunnerUsageProcedure } from "./work-agent-session-runner-usage";
import {
	contributorsProcedure,
	listProcedure,
	requestOutput,
} from "./work-agent-session-lists";
import {
	listEventsProcedure,
	recordEventsProcedure,
} from "./work-agent-session-event-logs";
import {
	listActivityProcedure,
	listRequestsProcedure,
	updateRequestProcedure,
} from "./work-agent-session-events";

/**
 * Local agent session status board.
 *
 * A human's local coding-agent hosts (Claude Code, Codex) report each
 * session's turn status through the Tedix plugin; the board lists that human's
 * own sessions by urgency. Organization and user come only from the
 * authenticated human principal, never from input, so no credential can read
 * or write another person's board.
 */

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

export const workAgentSessionsContractRouter = sessionsOs.router({
	recordOperation: recordOperationProcedure,
	listOperations: listOperationsProcedure,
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
			const { requireWorkspace } = await import("./workspace-guards");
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
				await import("@tedix/db/queries/request-filings/record");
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
	reconcileRunnerUsage: reconcileRunnerUsageProcedure,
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
