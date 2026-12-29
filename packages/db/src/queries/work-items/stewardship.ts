import { anyIds } from "../../core-store/pg-sql";
import { organizations } from "../../schema-pg/tables/access";
import { tedis } from "../../schema-pg/tables/tedis";
import { projects, workItems } from "../../schema-pg/tables/work";
import { WorkStewardshipPolicySchema } from "@tedix/api-contract/schemas/work-stewardship";
import { and, eq, isNull } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { WorkItem } from "../../schema/work-items";
import type { CreateWorkItemParams } from "./work-item-create";

/** Defaults confer stewardship only; admission and acceptance remain separate. */
export async function resolveWorkItemSteward(
	db: DbQueryClient,
	params: Pick<
		CreateWorkItemParams,
		| "orgId"
		| "projectId"
		| "workKind"
		| "accountableOwnerType"
		| "accountableOwnerId"
		| "stewardType"
		| "stewardId"
		| "metadata"
		| "executorType"
	>,
): Promise<{ stewardType?: "tedi"; stewardId?: string }> {
	if (
		params.accountableOwnerType ||
		params.accountableOwnerId ||
		params.stewardType ||
		params.stewardId ||
		params.executorType === "human"
	)
		return {};
	const [organization] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, params.orgId))
		.limit(1);
	const parsed = WorkStewardshipPolicySchema.safeParse(
		organization?.metadata?.workStewardship,
	);
	if (!parsed.success || !parsed.data?.enabled) return {};
	const policy = parsed.data;
	const [project] = params.projectId
		? await db
				.select({ leadTediId: projects.leadTediId })
				.from(projects)
				.where(
					and(
						eq(projects.orgId, params.orgId),
						eq(projects.id, params.projectId),
					),
				)
				.limit(1)
		: [];
	// An unknown/cross-tenant project must not acquire an unrelated default.
	if (params.projectId && !project) return {};
	const candidate =
		(params.projectId && policy.projectStewards[params.projectId]) ||
		(policy.useProjectLead && project?.leadTediId) ||
		policy.workKindStewards[params.workKind ?? "other"] ||
		policy.defaultTediId;
	if (!candidate) return {};
	return activeTediSteward(db, params.orgId, candidate);
}

async function activeTediSteward(
	db: DbQueryClient,
	orgId: string,
	tediId: string,
): Promise<{ stewardType?: "tedi"; stewardId?: string }> {
	const [tedi] = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.id, tediId),
				eq(tedis.organizationId, orgId),
				eq(tedis.status, "active"),
				isNull(tedis.retiredAt),
			),
		)
		.limit(1);
	return tedi ? { stewardType: "tedi", stewardId: tedi.id } : {};
}

/**
 * The tedi that work routing will hand this task to once it is accepted, when
 * the organization lets its steward tedis start tasks that are not coding.
 */
export async function resolveStartingSteward(
	db: DbQueryClient,
	item: Pick<
		WorkItem,
		"orgId" | "projectId" | "workKind" | "stewardType" | "stewardId"
	>,
): Promise<{ stewardType?: "tedi"; stewardId?: string }> {
	if (item.workKind === "coding") return {};
	const [organization] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, item.orgId))
		.limit(1);
	const policy = WorkStewardshipPolicySchema.safeParse(
		organization?.metadata?.workStewardship,
	).data;
	if (!policy?.enabled || !policy.autoRoute?.enabled) return {};
	if (item.stewardType !== "tedi" || !item.stewardId)
		return resolveWorkItemSteward(db, {
			orgId: item.orgId,
			projectId: item.projectId ?? undefined,
			workKind: item.workKind,
		});
	return activeTediSteward(db, item.orgId, item.stewardId);
}

/**
 * The organization's designated steward tedi for an ask: the project's
 * steward, the project lead when the policy uses leads, else the policy's
 * default tedi. Only an active, unretired tedi in the organization qualifies.
 */
export async function resolveDecisionSteward(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectId?: string | null;
		workItemId?: string | null;
	},
): Promise<{ id: string; slug: string; name: string } | null> {
	const [organization] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, params.orgId))
		.limit(1);
	const policy = WorkStewardshipPolicySchema.safeParse(
		organization?.metadata?.workStewardship,
	).data;
	if (!policy) return null;
	const [work] =
		!params.projectId && params.workItemId
			? await db
					.select({ projectId: workItems.projectId })
					.from(workItems)
					.where(
						and(
							eq(workItems.orgId, params.orgId),
							eq(workItems.id, params.workItemId),
						),
					)
					.limit(1)
			: [];
	const projectId = params.projectId ?? work?.projectId ?? null;
	const [project] =
		projectId && policy.useProjectLead
			? await db
					.select({ leadTediId: projects.leadTediId })
					.from(projects)
					.where(
						and(eq(projects.orgId, params.orgId), eq(projects.id, projectId)),
					)
					.limit(1)
			: [];
	const candidates = [
		projectId ? policy.projectStewards[projectId] : undefined,
		project?.leadTediId,
		policy.defaultTediId,
	].filter((id): id is string => Boolean(id));
	if (!candidates.length) return null;
	const eligible = await db
		.select({
			id: tedis.id,
			slug: tedis.slug,
			name: tedis.name,
			displayName: tedis.displayName,
		})
		.from(tedis)
		.where(
			and(
				anyIds(tedis.id, [...new Set(candidates)]),
				eq(tedis.organizationId, params.orgId),
				eq(tedis.status, "active"),
				isNull(tedis.retiredAt),
			),
		);
	// The rows come back in any order; the candidates carry the priority.
	const steward = candidates
		.map((id) => eligible.find((tedi) => tedi.id === id))
		.find((tedi) => tedi !== undefined);
	return steward
		? {
				id: steward.id,
				slug: steward.slug,
				name: steward.displayName ?? steward.name,
			}
		: null;
}
