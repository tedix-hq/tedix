import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	AppRuntimeTriggerSchema,
	appTriggerEnabled,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { listFactoryHealth } from "./factories/health";
import { booleanValue, jsonRead } from "../core-store/pg-sql";
import { chunkForBoundParams } from "../utils/batch";
import { organizations } from "../schema-pg/tables/access";
import { cmsSites } from "../schema-pg/tables/cms";
import { mcpEventSubscriptions, tenantBundles } from "../schema-pg/tables/mcp";
import { osGadgetRevisions, osGadgets } from "../schema-pg/tables/os-apps";
import { skillEntries, skillSchedules } from "../schema-pg/tables/skills";
import { projects, workDue } from "../schema-pg/tables/work";
import { commitmentWakeOutbox } from "../schema-pg/tables/work-interactions";

export async function listAutomationInventory(
	db: DbQueryClient,
	input: {
		after?: string;
		limit: number;
		artifactBucket?: Pick<R2Bucket, "get">;
	},
	now = new Date(),
) {
	const orgs = await db
		.select({
			organizationId: organizations.id,
			organizationName: organizations.name,
		})
		.from(organizations)
		.where(input.after ? gt(organizations.id, input.after) : undefined)
		.orderBy(asc(organizations.id))
		.limit(input.limit + 1);
	const page = orgs.slice(0, input.limit);
	// Grouped rows omit organizations without matches; readers default them to zero.
	const pageCounts = await Promise.all(
		chunkForBoundParams(
			page.map((org) => org.organizationId),
			50,
		).map((ids) =>
			db.batch([
				db
					.select({
						organizationId: commitmentWakeOutbox.orgId,
						count: sql<number>`count(*)`,
					})
					.from(commitmentWakeOutbox)
					.where(
						and(
							inArray(commitmentWakeOutbox.orgId, ids),
							isNull(commitmentWakeOutbox.completedAt),
						),
					)
					.groupBy(commitmentWakeOutbox.orgId),
				db
					.select({
						organizationId: workDue.orgId,
						kind: workDue.kind,
						count: sql<number>`count(*)`,
					})
					.from(workDue)
					.where(inArray(workDue.orgId, ids))
					.groupBy(workDue.orgId, workDue.kind),
				db
					.select({
						organizationId: mcpEventSubscriptions.organizationId,
						count: sql<number>`count(*)`,
					})
					.from(mcpEventSubscriptions)
					.where(
						and(
							inArray(mcpEventSubscriptions.organizationId, ids),
							gt(mcpEventSubscriptions.expiresAt, now.toISOString()),
						),
					)
					.groupBy(mcpEventSubscriptions.organizationId),
				db
					.select({
						organizationId: cmsSites.organizationId,
						count: sql<number>`count(*)`,
					})
					.from(cmsSites)
					.where(
						and(
							inArray(cmsSites.organizationId, ids),
							sql`exists (select 1 from ${tenantBundles} where ${tenantBundles.slug} = ${cmsSites.slug} and ${tenantBundles.isActive} = ${booleanValue(true)})`,
						),
					)
					.groupBy(cmsSites.organizationId),
			]),
		),
	);
	const wakes = pageCounts.flatMap(([rows]) => rows);
	const due = pageCounts.flatMap(([, rows]) => rows);
	const subscriptions = pageCounts.flatMap(([, , rows]) => rows);
	const sites = pageCounts.flatMap(([, , , rows]) => rows);
	const countFor = (
		counts: { organizationId: string; count: number }[],
		organizationId: string,
	) =>
		Number(
			counts.find((row) => row.organizationId === organizationId)?.count ?? 0,
		);
	const recurringTemplates = jsonRead(
		projects.metadata,
		["recurringWork"],
		"json",
	);
	const rows = await Promise.all(
		page.map(async ({ organizationId, organizationName }) => {
			const [recurring, schedules, archived, apps] = await db.batch([
				db
					.select({
						enabled: sql<number>`count(*) FILTER (WHERE coalesce(template.value->'enabled', 'null'::jsonb) IN ('true'::jsonb, '1'::jsonb, 'null'::jsonb))`,
						disabled: sql<number>`count(*) FILTER (WHERE template.value->'enabled' IN ('false'::jsonb, '0'::jsonb))`,
					})
					.from(projects)
					.innerJoin(
						sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${recurringTemplates}) = 'array' THEN ${recurringTemplates} ELSE '[]'::jsonb END) AS template(value)`,
						sql`true`,
					)
					.where(
						and(
							eq(projects.orgId, organizationId),
							isNull(projects.archivedAt),
						),
					),
				db
					.select({
						total: sql<number>`count(*)`.as("total_schedules"),
						disabled:
							sql<number>`count(case when ${skillSchedules.enabled} = ${booleanValue(false)} then 1 end)`.as(
								"disabled_schedules",
							),
					})
					.from(skillSchedules)
					.where(eq(skillSchedules.organizationId, organizationId)),
				db
					.select({ count: sql<number>`count(*)` })
					.from(skillEntries)
					.where(
						and(
							eq(skillEntries.organizationId, organizationId),
							eq(skillEntries.lifecycleState, "archived"),
							sql`(
                                exists (select 1 from ${skillSchedules}
                                    where ${skillSchedules.organizationId} = ${organizationId}
                                    and ${skillSchedules.skillId} = ${skillEntries.id})
                                or exists (select 1 from ${projects}
                                    where ${projects.orgId} = ${organizationId}
                                    and ${jsonRead(projects.metadata, ["factory", "skillId"])} = ${skillEntries.id})
                            )`,
						),
					),
				db
					.select({
						triggers: sql<string>`coalesce(${jsonRead(sql`${osGadgetRevisions.manifest}::jsonb`, ["config", "triggers"])}, '[]')`,
						choices: osGadgets.triggerEnabled,
					})
					.from(osGadgets)
					.innerJoin(
						osGadgetRevisions,
						and(
							eq(osGadgetRevisions.id, osGadgets.currentRevisionId),
							eq(osGadgetRevisions.organizationId, osGadgets.organizationId),
						),
					)
					.where(
						and(
							eq(osGadgets.organizationId, organizationId),
							eq(osGadgets.status, "active"),
							eq(osGadgets.hasRuntimeTriggers, true),
						),
					),
			]);
			const osAppTriggers = { enabled: 0, disabled: 0, disabledSchedules: 0 };
			for (const app of apps) {
				for (const raw of JSON.parse(app.triggers) as unknown[]) {
					const parsed = AppRuntimeTriggerSchema.safeParse(raw);
					if (!parsed.success) continue;
					const trigger = parsed.data;
					const enabled = appTriggerEnabled(trigger, app.choices);
					osAppTriggers[enabled ? "enabled" : "disabled"]++;
					if (!enabled && trigger.kind === "schedule")
						osAppTriggers.disabledSchedules++;
				}
			}
			// Use the delivery verdict, never treat an enabled lane as proof of health.
			const health = await listFactoryHealth(db, {
				orgId: organizationId,
				now,
				runLimit: 5,
				artifactBucket: input.artifactBucket,
			});
			const factories = {
				healthy: 0,
				idle: 0,
				paused: 0,
				archived: Number(archived[0]!.count),
				failing: 0,
				not_firing: 0,
				pending: 0,
			};
			for (const factory of health) factories[factory.verdict]++;
			return {
				organizationId,
				organizationName,
				osAppTriggers,
				recurringWork: {
					enabled: Number(recurring[0]!.enabled),
					disabled: Number(recurring[0]!.disabled),
				},
				commitmentWakesPending: countFor(wakes, organizationId),
				workDueByKind: Object.fromEntries(
					due
						.filter((row) => row.organizationId === organizationId)
						.map((row) => [row.kind, Number(row.count)]),
				),
				mcpSubscriptions: countFor(subscriptions, organizationId),
				factories,
				cmsTenantSites: countFor(sites, organizationId),
				skillSchedules: Number(schedules[0]!.total),
				disabledSchedules: Number(schedules[0]!.disabled),
			};
		}),
	);
	return {
		organizations: rows,
		nextCursor: orgs.length > input.limit ? page.at(-1)!.organizationId : null,
	};
}
