import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { booleanValue, coreStore, jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema/organizations";
import { projects } from "../schema/projects";
import { osGadgets, osGadgetRevisions } from "../schema/os-gadgets";
import { skillEntries, skillSchedules } from "../schema/cognitive";
import { mcpEventSubscriptions } from "../schema/mcp-event-subscriptions";
import { commitmentWakeOutbox } from "../schema/commitment-wake-outbox";
import { workDue } from "../schema/work-due";
import { cmsSites } from "../schema/cms-sites";
import { tenantBundles } from "../schema/tenant-bundles";
import {
	AppRuntimeTriggerSchema,
	appTriggerEnabled,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { listFactoryHealth } from "./factories/health";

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
	const postgres = coreStore(db) === "postgres";
	const recurringTemplates = jsonRead(
		db,
		projects.metadata,
		["recurringWork"],
		"json",
	);
	const rows = await Promise.all(
		page.map(async ({ organizationId, organizationName }) => {
			const [
				recurring,
				wakes,
				due,
				subscriptions,
				sites,
				schedules,
				archived,
				apps,
			] = await db.batch([
				db
					.select({
						enabled: postgres
							? sql<number>`count(*) FILTER (WHERE coalesce(template.value->'enabled', 'null'::jsonb) IN ('true'::jsonb, '1'::jsonb, 'null'::jsonb))`
							: sql<number>`coalesce(sum(coalesce(json_extract(template.value, '$.enabled'), 1) = 1), 0)`,
						disabled: postgres
							? sql<number>`count(*) FILTER (WHERE template.value->'enabled' IN ('false'::jsonb, '0'::jsonb))`
							: sql<number>`coalesce(sum(json_extract(template.value, '$.enabled') = 0), 0)`,
					})
					.from(projects)
					.innerJoin(
						postgres
							? sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${recurringTemplates}) = 'array' THEN ${recurringTemplates} ELSE '[]'::jsonb END) AS template(value)`
							: sql`json_each(${projects.metadata}, '$.recurringWork') AS template`,
						sql`true`,
					)
					.where(
						and(
							eq(projects.orgId, organizationId),
							isNull(projects.archivedAt),
						),
					),
				db
					.select({ count: sql<number>`count(*)` })
					.from(commitmentWakeOutbox)
					.where(
						and(
							eq(commitmentWakeOutbox.orgId, organizationId),
							isNull(commitmentWakeOutbox.completedAt),
						),
					),
				db
					.select({ kind: workDue.kind, count: sql<number>`count(*)` })
					.from(workDue)
					.where(eq(workDue.orgId, organizationId))
					.groupBy(workDue.kind),
				db
					.select({ count: sql<number>`count(*)` })
					.from(mcpEventSubscriptions)
					.where(
						and(
							eq(mcpEventSubscriptions.organizationId, organizationId),
							gt(mcpEventSubscriptions.expiresAt, now.toISOString()),
						),
					),
				db
					.select({ count: sql<number>`count(*)` })
					.from(cmsSites)
					.where(
						and(
							eq(cmsSites.organizationId, organizationId),
							sql`exists (select 1 from ${tenantBundles} where ${tenantBundles.slug} = ${cmsSites.slug} and ${tenantBundles.isActive} = ${booleanValue(db, true)})`,
						),
					),
				db
					.select({
						total: sql<number>`count(*)`.as("total_schedules"),
						disabled:
							sql<number>`count(case when ${skillSchedules.enabled} = ${booleanValue(db, false)} then 1 end)`.as(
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
                                    and ${jsonRead(db, projects.metadata, ["factory", "skillId"])} = ${skillEntries.id})
                            )`,
						),
					),
				db
					.select({
						triggers: sql<string>`coalesce(${jsonRead(db, postgres ? sql`${osGadgetRevisions.manifest}::jsonb` : osGadgetRevisions.manifest, ["config", "triggers"])}, '[]')`,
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
				commitmentWakesPending: Number(wakes[0]!.count),
				workDueByKind: Object.fromEntries(
					due.map((row) => [row.kind, Number(row.count)]),
				),
				mcpSubscriptions: Number(subscriptions[0]!.count),
				factories,
				cmsTenantSites: Number(sites[0]!.count),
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
