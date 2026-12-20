import { implement } from "@orpc/server";
import {
	ProjectHealthJudgmentSchema,
	projectsContract,
} from "@tedix/api-contract/contracts/projects";
import { FACTORY_HEALTH_DEFAULT_RUNS } from "@tedix/api-contract/schemas/factories";
import { listFactoryScoreboard } from "@tedix/db/queries/factory-scoreboard";
import { listFactoryHealth } from "@tedix/db/queries/factories/health";
import { getObjectiveById } from "@tedix/db/queries/tedi-objectives";
import {
	getTodayProjectTotals,
	getTodayProjectWorkCounts,
} from "@tedix/db/queries/today-project";
import {
	listWorkProjectHealthJudgments,
	recordWorkProjectHealthJudgment,
} from "@tedix/db/queries/work-items/health";
import { requireOrgIdOrInput } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { assertProjectAccess } from "./project-access";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { verifiedWorkFactoryMutator } from "./work-items/access-guards";
import { rethrowWorkControlError } from "./work-items/work-item-errors";

const authOs = implement(projectsContract)
	.$context<BaseContext>()
	.use(withAuth);

export const getFactoryScoreboardProcedure = authOs.getFactoryScoreboard
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input?.organizationId);
		const now = new Date();
		// Loops carry the inspect_factory_health verdict itself, computed over
		// the same run window, so the portfolio and the CLI cannot disagree.
		const [scoreboard, health] = await Promise.all([
			listFactoryScoreboard(context.db, { orgId, now }),
			listFactoryHealth(context.db, {
				orgId,
				now,
				runLimit: FACTORY_HEALTH_DEFAULT_RUNS,
				artifactBucket: context.env.SKILL_ARTIFACTS,
			}),
		]);
		const verdicts = new Map(health.map((entry) => [entry.skillId, entry]));
		return {
			...scoreboard,
			data: scoreboard.data.map((entry) => {
				const loop =
					entry.kind === "skill_loop" ? verdicts.get(entry.id) : undefined;
				return {
					...entry,
					verdict: loop?.verdict ?? null,
					verdictReason: loop?.reason ?? null,
					slug: loop?.slug ?? null,
				};
			}),
		};
	});

/**
 * A judgment's target as an ISO datetime. It inherits the project's free-text
 * targetDate, so "2026-08-31" (stored for TEDIX-UNIFIED-OS) became a row the
 * output schema rejected: the write committed and the caller got a 500, and
 * every later list of that project failed too. A bare date means midnight UTC;
 * anything else unparseable has no target.
 */
export function judgmentTargetAt(
	value: string | null | undefined,
): string | null {
	if (!value) return null;
	if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00:00.000Z`;
	const time = Date.parse(value);
	return Number.isNaN(time) ? null : new Date(time).toISOString();
}

export const recordHealthJudgmentProcedure = authOs.recordHealthJudgment
	.use(AUTHZ.objectiveWrite)
	.handler(async ({ input, context }) => {
		const project = await assertProjectAccess(context, input.id);
		const actor = await verifiedWorkFactoryMutator(context, project.orgId);
		let row: Awaited<ReturnType<typeof recordWorkProjectHealthJudgment>>;
		try {
			row = await recordWorkProjectHealthJudgment(context.db, {
				id: crypto.randomUUID(),
				orgId: project.orgId,
				projectId: project.id,
				status: input.health,
				summary: input.summary,
				actorType: actor.type,
				actorId: actor.id,
				actorSessionId: actor.sessionId,
				externalSessionKey: actor.externalSessionKey,
				observedAt: new Date().toISOString(),
				targetAt: input.targetAt ?? judgmentTargetAt(project.targetDate),
			});
		} catch (error) {
			rethrowWorkControlError(error, { invalidPrincipal: "forbidden" });
		}
		return ProjectHealthJudgmentSchema.parse({
			id: row.id,
			orgId: row.orgId,
			projectId: row.projectId,
			health: row.status,
			summary: row.summary,
			judgedByType: row.actorType,
			judgedById: row.actorId,
			observedAt: row.observedAt,
			targetAt: judgmentTargetAt(row.targetAt),
		});
	});

export const listHealthJudgmentsProcedure = authOs.listHealthJudgments
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const project = await assertProjectAccess(context, input.id);
		const rows = await listWorkProjectHealthJudgments(context.db, {
			orgId: project.orgId,
			projectId: project.id,
			limit: input.limit,
			before: input.before,
		});
		return rows.map((row) =>
			ProjectHealthJudgmentSchema.parse({
				id: row.id,
				orgId: row.orgId,
				projectId: row.projectId,
				health: row.status,
				summary: row.summary,
				judgedByType: row.actorType,
				judgedById: row.actorId,
				observedAt: row.observedAt,
				targetAt: judgmentTargetAt(row.targetAt),
			}),
		);
	});

export const getContinuityProcedure = authOs.getContinuity
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context);
		const { readContinuity, CONTINUITY_INVENTORY_REUSE_MS } =
			await import("../../lib/stall-attention");
		return readContinuity(
			context.db,
			orgId,
			new Date(),
			input.after,
			undefined,
			context.env.ENVIRONMENT,
			CONTINUITY_INVENTORY_REUSE_MS,
		);
	});

export const getTodayTotalsProcedure = authOs.getTodayTotals
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const project = await assertProjectAccess(context, input.id);
		if (
			Date.parse(input.until) <= Date.parse(input.since) ||
			Date.parse(input.until) - Date.parse(input.since) > 26 * 3600000
		)
			throw createError(ErrorCodes.BAD_REQUEST, "Choose one local day");
		if (input.workOnly)
			return {
				work: await getTodayProjectWorkCounts(context.db, {
					orgId: project.orgId,
					projectId: project.id,
					since: input.since,
					until: input.until,
				}),
			};
		if (!input.personId || !input.excludeOutputId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Today post receipts require a person and an output to exclude",
			);
		let needsYou: number | null = null;
		if (input.includeDeckCount) {
			const person = await verifiedActiveWorkActor(context, project.orgId);
			if (person.type !== "user" || person.id !== input.personId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Today attention totals require the signed-in person's own Decisions",
				);
			const { loadDeckProjection } =
				await import("../../services/attention-projection");
			const deck = await loadDeckProjection(context, {
				projectId: project.id,
				timeZone: input.timeZone,
				gadgetId: input.gadgetId,
				limit: 100,
			});
			if (!deck.complete)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Decisions count is incomplete",
				);
			needsYou = deck.count;
		}
		const totals = await getTodayProjectTotals(context.db, {
			orgId: project.orgId,
			projectId: project.id,
			personId: input.personId,
			excludeOutputId: input.excludeOutputId,
			since: input.since,
			until: input.until,
		});
		const objective = project.objectiveId
			? await getObjectiveById(context.db, project.objectiveId)
			: null;
		const { receiptsJson, ...counts } = totals;
		return {
			...counts,
			needsYou,
			receipts: JSON.parse(receiptsJson),
			objective:
				objective?.orgId === project.orgId
					? (objective.description ?? objective.title)
					: null,
		};
	});
