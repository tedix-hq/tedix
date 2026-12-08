import { and, eq, getColumns, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { selectedStoredColumns } from "./factory-state";
import {
	externalAgentPrincipals as d1ExternalAgentPrincipals,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import { projects as d1Projects } from "../../schema/projects";
import { tedis as d1Tedis } from "../../schema/tedis";
import {
	workItems as d1WorkItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { workCases as d1WorkCases } from "../../schema/work-factory";

export class WorkControlError extends Error {
	constructor(
		readonly code:
			| "NOT_FOUND"
			| "CONFLICT"
			| "INVALID_PRINCIPAL"
			| "INVALID_TRANSITION"
			| "NOT_ELIGIBLE"
			| "CAPACITY_EXHAUSTED"
			| "BUDGET_EXHAUSTED",
		message: string,
	) {
		super(`${code}: ${message}`);
		this.name = "WorkControlError";
	}
}

export function buildActivePrincipalStatement(
	db: DbQueryClient,
	params: {
		orgId: string;
		type: "user" | "tedi" | "external_agent" | "system";
		id: string;
	},
) {
	const members = coreTable(db, d1OrganizationMembers);
	const agents = coreTable(db, d1ExternalAgentPrincipals);
	const workers = coreTable(db, d1Tedis);
	if (params.type === "user")
		return db
			.select({ id: members.id })
			.from(members)
			.where(
				and(
					eq(members.organizationId, params.orgId),
					eq(members.userId, params.id),
					eq(members.status, "active"),
				),
			)
			.limit(1);
	if (params.type === "tedi")
		return db
			.select({ id: workers.id })
			.from(workers)
			.where(
				and(
					eq(workers.organizationId, params.orgId),
					eq(workers.id, params.id),
					isNull(workers.retiredAt),
				),
			)
			.limit(1);
	if (params.type === "external_agent")
		return db
			.select({ id: agents.id })
			.from(agents)
			.where(
				and(
					eq(agents.organizationId, params.orgId),
					eq(agents.id, params.id),
					eq(agents.status, "active"),
				),
			)
			.limit(1);
	return db
		.select({ id: sql<string>`${params.id}`.as("id") })
		.from(sql`(SELECT 1) principal`)
		.where(sql`${params.id}='tedix'`);
}

export async function requireActivePrincipal(
	db: DbQueryClient,
	params: Parameters<typeof buildActivePrincipalStatement>[1],
): Promise<void> {
	if (params.type === "system") {
		if (params.id !== "tedix")
			throw new WorkControlError(
				"INVALID_PRINCIPAL",
				`${params.type}:${params.id} is not active in organization ${params.orgId}`,
			);
		return;
	}
	const [row] = await buildActivePrincipalStatement(db, params);
	if (!row)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			`${params.type}:${params.id} is not active in organization ${params.orgId}`,
		);
}

export function buildExternalSessionStatement(
	db: DbQueryClient,
	params: {
		orgId: string;
		principalId: string;
		sessionId: string;
		externalSessionKey: string;
	},
) {
	const sessions = coreTable(db, d1ExternalAgentSessions);
	return db
		.select({
			id: sessions.id,
			harness: sessions.harness,
			modelProvider: sessions.modelProvider,
			modelId: sessions.modelId,
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.organizationId, params.orgId),
				eq(sessions.principalId, params.principalId),
				eq(sessions.id, params.sessionId),
				eq(sessions.externalSessionKey, params.externalSessionKey),
				eq(sessions.status, "active"),
			),
		)
		.limit(1);
}

export async function requireExternalSession(
	db: DbQueryClient,
	params: Parameters<typeof buildExternalSessionStatement>[1],
): Promise<void> {
	const [row] = await buildExternalSessionStatement(db, params);
	if (!row)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"External-agent session fence is not active",
		);
}

export async function requireWorkItem(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	const row = (
		await db
			.select(selectedStoredColumns(db, d1WorkItems, workItemStoredColumns))
			.from(workItems)
			.where(and(eq(workItems.orgId, orgId), eq(workItems.id, id)))
			.limit(1)
	)[0];
	if (!row)
		throw new WorkControlError("NOT_FOUND", `Work Item ${id} was not found`);
	return row;
}

export async function requireProject(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const projects = coreTable(db, d1Projects);
	const row = (
		await db
			.select()
			.from(projects)
			.where(and(eq(projects.orgId, orgId), eq(projects.id, id)))
			.limit(1)
	)[0];
	if (!row)
		throw new WorkControlError("NOT_FOUND", `Project ${id} was not found`);
	return row;
}

export function workCaseObjective(db: DbQueryClient) {
	const projects = coreTable(db, d1Projects);
	const cases = coreTable(db, d1WorkCases);
	const projectObjective = db
		.select({ objectiveId: projects.objectiveId })
		.from(projects)
		.where(
			and(eq(projects.id, cases.projectId), eq(projects.orgId, cases.orgId)),
		);
	return sql<
		string | null
	>`case when ${cases.projectId} is null then ${cases.objectiveId} else (${projectObjective}) end`;
}

export function workCaseColumns(db: DbQueryClient) {
	return {
		...getColumns(coreTable(db, d1WorkCases)),
		objectiveId: workCaseObjective(db).as("objective_id"),
	};
}

export async function requireWorkCase(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const workCases = coreTable(db, d1WorkCases);
	const row = (
		await db
			.select(workCaseColumns(db))
			.from(workCases)
			.where(and(eq(workCases.orgId, orgId), eq(workCases.id, id)))
			.limit(1)
	)[0];
	if (!row) throw new WorkControlError("NOT_FOUND", `Case ${id} was not found`);
	return row;
}
