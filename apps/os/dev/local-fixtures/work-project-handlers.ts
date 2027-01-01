/**
 * Local fixture handlers: projects, relations, graph health and external agents.
 */

import type * as z from "zod";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import type { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import type { ContinuityPageSchema } from "@tedix/api-contract/schemas/work-attention";
import { fid, ORG_ID, RpcError, SKILL_REVENUE, T0, TEDI_MILES } from "./core";
import { paginate, type Pagination } from "./lookups";
import { TEDIS } from "./tedis";
import { localExternalAgentPrincipal } from "./work-run-fixtures";
import {
	localProject,
	orgGraphHealthFor,
	OWNER_BRIEF,
	PROJECTS,
	WORK_GRAPH_HEALTH,
	WORK_ITEMS,
	WORK_ITEM_RELATIONS,
	workItemsInScope,
} from "./work";

const LOCAL_HEALTH_JUDGMENTS: Array<
	Record<string, unknown> & {
		id: string;
		projectId: string;
		observedAt: string;
	}
> = [];

const LOCAL_GOALS: Objective[] = [
	{
		id: fid("d5", 1),
		tediId: null,
		accountableOwnerType: "user" as const,
		accountableOwnerId: "dev-operator",
		orgId: ORG_ID,
		purposeCharterId: null,
		title: "Customers trust every recommendation",
		description: null,
		approach: null,
		successCriteria:
			"Every recommendation is timely, evidence-backed, and easy to act on.",
		constraints: null,
		type: "standing" as const,
		status: "active" as const,
		riskLevel: "medium" as const,
		priority: 1,
		gateConfig: null,
		budgetConfig: null,
		progress: null,
		createdAt: T0,
		updatedAt: null,
		completedAt: null,
	},
];
const localGoalEdits = new Map<string, Objective>();

export function resetLocalGoalEdits(): void {
	localGoalEdits.clear();
	for (const project of PROJECTS) project.objectiveId = null;
}

function localGoal(id: string | null) {
	return id
		? (localGoalEdits.get(id) ?? LOCAL_GOALS.find((row) => row.id === id))
		: undefined;
}

export const projectHandlers: Record<string, (input: never) => unknown> = {
	"tediObjectives/list": (input: Pagination | undefined) =>
		paginate(
			LOCAL_GOALS.map((goal) => localGoalEdits.get(goal.id) ?? goal).filter(
				(goal) => goal.status !== "failed",
			),
			input,
		),
	"tediObjectives/delete": ({ id }: { id: string }) => {
		const goal = localGoal(id);
		if (!goal) throw new RpcError("NOT_FOUND", "Objective not found");
		localGoalEdits.set(id, { ...goal, status: "failed" });
		return { success: true, deletedId: id };
	},
	"tediObjectives/update": ({
		id,
		...fields
	}: { id: string } & Partial<
		Pick<
			Objective,
			| "accountableOwnerType"
			| "accountableOwnerId"
			| "title"
			| "successCriteria"
			| "status"
		>
	>) => {
		const goal = localGoal(id);
		if (!goal) throw new RpcError("NOT_FOUND", "Objective not found");
		const saved = { ...goal, ...fields, updatedAt: new Date().toISOString() };
		localGoalEdits.set(id, saved);
		return saved;
	},
	"projects/getContinuity": (): z.infer<typeof ContinuityPageSchema> => ({
		stalls: [],
		promises: [],
		next: null,
	}),
	"projects/list": (input: (Pagination & { ids?: string[] }) | undefined) =>
		paginate(
			PROJECTS.filter((project) => input?.ids?.includes(project.id) ?? true),
			input,
		),
	"projects/get": (input: { id: string }) => {
		const project = localProject(input.id);
		const goal = localGoal(project.objectiveId);
		return {
			...project,
			objective: goal
				? { id: goal.id, title: goal.title, priority: goal.priority }
				: null,
		};
	},
	"projects/update": (input: {
		id: string;
		targetDate?: string | null;
		objectiveId?: string | null;
	}) => {
		const row = localProject(input.id);
		if (
			input.objectiveId !== undefined &&
			input.objectiveId !== row.objectiveId
		) {
			const objectiveId = input.objectiveId;
			if (objectiveId && !localGoal(objectiveId))
				throw new RpcError("NOT_FOUND", "Goal not found");
			const tasks = workItemsInScope(row.id);
			if (row.objectiveId && tasks.length)
				throw new RpcError(
					"CONFLICT",
					"This project already has tasks and its goal cannot change.",
				);
			row.objectiveId = objectiveId;
			if (objectiveId) {
				WORK_ITEMS.forEach((item, index) => {
					if (
						item.projectId === row.id &&
						!item.objectiveId &&
						(!item.workClass || item.workClass === "objective")
					)
						WORK_ITEMS[index] = {
							...item,
							objectiveId,
							workClass: "objective",
						};
				});
			}
		}
		if (input.targetDate !== undefined) row.targetDate = input.targetDate;
		row.updatedAt = new Date().toISOString();
		return row;
	},
	"projects/getTodayTotals": (input: {
		id: string;
		since: string;
		until: string;
	}) => {
		const items = workItemsInScope(localProject(input.id).id);
		const count = (field: "completedAt" | "landedAt" | "createdAt") =>
			items.filter((item) => {
				const at = Date.parse(item[field] ?? "");
				return at >= Date.parse(input.since) && at < Date.parse(input.until);
			}).length;
		return {
			work: {
				completed: count("completedAt"),
				landed: count("landedAt"),
				opened: count("createdAt"),
			},
		};
	},
	"projects/getRollup": (input: { id: string }) => {
		const items = workItemsInScope(localProject(input.id).id);
		const done = items.filter((row) => row.disposition === "completed").length;
		const byDisposition: Record<string, number> = {};
		for (const row of items)
			byDisposition[row.disposition] =
				(byDisposition[row.disposition] ?? 0) + 1;
		return {
			projectId: input.id,
			total: items.length,
			byDisposition,
			byWorkKind: {},
			percentDone: items.length ? done / items.length : 0,
			aggregateDisposition: items.length ? "accepted" : "empty",
			distinctExecutors: [],
			topLevelItems: items.map(({ id, workKind, title, disposition }) => ({
				id,
				workKind,
				title,
				disposition,
			})),
			truncated: false,
		};
	},
	"projects/getPortfolio": () => ({
		data: PROJECTS.map((project) => {
			const items = workItemsInScope(project.id);
			const byDisposition: Record<string, number> = {};
			for (const row of items)
				byDisposition[row.disposition] =
					(byDisposition[row.disposition] ?? 0) + 1;
			const lead = TEDIS.find((tedi) => tedi.id === project.leadTediId);
			const next =
				items.find((row) => row.disposition === "accepted") ??
				items.find((row) => row.disposition === "proposed");
			return {
				project,
				leadTediName: lead ? lead.displayName || lead.name : null,
				total: items.length,
				byDisposition,
				next: next ? { id: next.id, title: next.title } : null,
				health: null,
				lastActivityAt: null,
			};
		}),
	}),
	"projects/getFactoryScoreboard": () => ({
		data: [
			{
				kind: "skill_loop" as const,
				id: SKILL_REVENUE,
				name: "Weekly revenue report",
				tediId: TEDI_MILES,
				tediName: "Miles",
				cron: "0 7 * * *",
				runs: 7,
				succeeded: 7,
				lastRunAt: "2026-10-08 07:00:00",
				outputs: 0,
				workClosed: 0,
				lastResult: null,
				paused: false,
				idle: true,
				verdict: "idle" as const,
				verdictReason:
					"Run run-revenue-7 succeeded but created no Work, comments or Output revisions.",
			},
		],
		since: "2026-10-01T00:00:00.000Z",
	}),
	"projects/listHealthJudgments": (input: {
		id: string;
		limit?: number;
		before?: { observedAt: string; id: string };
	}) => {
		localProject(input.id);
		const { before } = input;
		return LOCAL_HEALTH_JUDGMENTS.filter(
			(row) =>
				row.projectId === input.id &&
				(!before ||
					row.observedAt < before.observedAt ||
					(row.observedAt === before.observedAt && row.id < before.id)),
		)
			.sort(
				(a, b) =>
					b.observedAt.localeCompare(a.observedAt) || b.id.localeCompare(a.id),
			)
			.slice(0, input.limit ?? 50);
	},
	"projects/recordHealthJudgment": (input: {
		id: string;
		health: string;
		summary: string;
	}) => {
		const project = localProject(input.id);
		const row = {
			id: crypto.randomUUID(),
			orgId: project.orgId,
			projectId: input.id,
			health: input.health,
			summary: input.summary,
			judgedByType: "user",
			judgedById: "local-user",
			observedAt: new Date().toISOString(),
			targetAt: null,
		};
		LOCAL_HEALTH_JUDGMENTS.unshift(row);
		return row;
	},

	// --- work graph diagnostics ---
	"workItems/listRelations": (
		input: { projectId?: string; limit?: number } | undefined,
	) => {
		const ids = new Set(
			workItemsInScope(input?.projectId).map((row) => row.id),
		);
		const relations = WORK_ITEM_RELATIONS.filter(
			(row) =>
				input?.projectId === undefined ||
				(ids.has(row.fromWorkItemId) && ids.has(row.toWorkItemId)),
		);
		const limit = input?.limit ?? 500;
		return {
			relations: relations.slice(0, limit),
			truncated: relations.length > limit,
		};
	},
	"workItems/getOrgGraphHealth": (
		input: { projectId?: string; limit?: number } | undefined,
	) => orgGraphHealthFor(input?.projectId, input?.limit ?? 20),
	"workItems/getWorkGraphHealth": () => WORK_GRAPH_HEALTH,

	// --- purpose ---
	"organizationPurpose/getOwnerBrief": () => OWNER_BRIEF,
	"externalAgentIdentity/listPrincipals": () => [localExternalAgentPrincipal],
	"externalAgentIdentity/setWorkManagement": (input: {
		principalId: string;
		grant: z.infer<typeof ExternalAgentWorkManagementGrantSchema> | null;
	}) => {
		if (input.principalId !== localExternalAgentPrincipal.id)
			throw new RpcError("NOT_FOUND", "External-agent principal not found");
		if (input.grant === null)
			delete localExternalAgentPrincipal.metadata.workManagement;
		else localExternalAgentPrincipal.metadata.workManagement = input.grant;
		localExternalAgentPrincipal.updatedAt = new Date().toISOString();
		return localExternalAgentPrincipal;
	},
};
