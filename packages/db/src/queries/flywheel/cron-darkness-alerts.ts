import { and, eq, inArray } from "drizzle-orm";
import type { DbClient } from "../../client";
import { workItems } from "../../schema-pg/tables/work";
import { workItemPurposeFor } from "../work-items/purpose";
import {
	createWorkItem,
	type CreateWorkItemParams,
} from "../work-items/work-item-create";
import type { DarkCognitiveCron } from "./cron-darkness";

/** Provenance source tag for cron-darkness alert work items. */
const CRON_DARKNESS_ALERT_SOURCE = "flywheel.cronDarknessCheck";

/**
 * Deterministic dedupe key: one alert work item per tedi, ever —
 * `uniq_work_items_org_source_intent` makes (orgId, sourceIntentId) unique, so
 * repeated dark days refresh the same item instead of duplicating.
 */
export function cronDarknessSourceIntentId(tediId: string): string {
	return `flywheel-cron-darkness:${tediId}`;
}

/**
 * Create or refresh one org-visible alert per dark tedi. The deterministic
 * {@link cronDarknessSourceIntentId} keeps repeated findings on one Work Item.
 * Refreshes only update proposed or accepted alerts, leaving resolved alerts closed.
 */
export async function upsertCronDarknessWorkItems(
	db: DbClient,
	darkCrons: DarkCognitiveCron[],
	nowIso: string,
): Promise<{ sourceIntentIds: string[] }> {
	const byTedi = new Map<string, DarkCognitiveCron[]>();
	for (const cron of darkCrons) {
		const list = byTedi.get(cron.tediId) ?? [];
		list.push(cron);
		byTedi.set(cron.tediId, list);
	}

	const sourceIntentIds: string[] = [];
	for (const [tediId, tediDark] of byTedi) {
		const first = tediDark[0]!;
		const label = first.tediSlug ?? tediId;
		const lines = tediDark.map(
			(cron) =>
				`- ${cron.cronName} (every ${cron.expectedIntervalHours}h): last stamp ${cron.lastStartedAt ?? "never"} — dark for ${cron.hoursSinceLastExecution}h`,
		);
		const sourceIntentId = cronDarknessSourceIntentId(tediId);
		const values = {
			id: crypto.randomUUID(),
			orgId: first.orgId,
			title: `Cognitive crons dark: ${label} — ${tediDark.length}/${first.expectedCronCount} overdue`,
			description: [
				`The cognitive consolidation tier for ${label} stopped stamping executions (tedi_cron_executions). A loop execution that cannot show a durable stamp did not happen.`,
				...lines,
				`Observed by the daily cron-darkness check at ${nowIso}. Check the tedi's cron schedule and the Agent runtime's onCronFire dispatch.`,
			].join("\n"),
			workKind: "incident",
			priority: "high",
			accountableOwnerType: "system",
			accountableOwnerId: "flywheel",
			...workItemPurposeFor({
				workClass: "incident",
				now: new Date(nowIso),
			}),
			stewardType: "tedi",
			stewardId: tediId,
			sourceIntentId,
			provenance: { source: CRON_DARKNESS_ALERT_SOURCE, tediId },
			metadata: {
				source: CRON_DARKNESS_ALERT_SOURCE,
				tediId,
				observedAt: nowIso,
				darkCrons: tediDark.map((cron) => ({
					cronName: cron.cronName,
					expectedIntervalHours: cron.expectedIntervalHours,
					lastStartedAt: cron.lastStartedAt,
					lastStatus: cron.lastStatus,
					hoursSinceLastExecution: cron.hoursSinceLastExecution,
				})),
			},
			createdAt: nowIso,
		} satisfies CreateWorkItemParams;
		const [existing] = await db
			.select({ id: workItems.id, disposition: workItems.disposition })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, first.orgId),
					eq(workItems.sourceIntentId, sourceIntentId),
				),
			)
			.limit(1);
		if (!existing) {
			await createWorkItem(db, values);
		} else if (["proposed", "accepted"].includes(existing.disposition)) {
			await db
				.update(workItems)
				.set({
					title: values.title,
					description: values.description,
					metadata: values.metadata,
					updatedAt: nowIso,
				})
				.where(
					and(
						eq(workItems.orgId, first.orgId),
						eq(workItems.id, existing.id),
						inArray(workItems.disposition, ["proposed", "accepted"]),
					),
				);
		}
		sourceIntentIds.push(sourceIntentId);
	}
	return { sourceIntentIds };
}
