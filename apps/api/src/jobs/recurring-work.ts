/**
 * Recurring Work: each project template in `metadata.recurringWork` files one
 * Work Item per month (e.g. "Bewirtungsbelege November 2026").
 *
 * The item's sourceIntentId is `recurring:<projectId>:<key>:<YYYY-MM>`, which
 * the org-scoped unique index makes the idempotency key: a repeated or
 * overlapping tick finds the existing item and files nothing. Items are filed
 * as proposed; accepting them stays with the people and tedis who own them.
 */

import {
	type RecurringWorkTemplate,
	RecurringWorkTemplateSchema,
} from "@tedix/api-contract/schemas/work-attention";
import type { DbClient } from "@tedix/db/client";
import { iterateProjectsWithRecurringWork } from "@tedix/db/queries/projects/recurring-work";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import {
	resolveWorkItemPurpose,
	WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS,
} from "@tedix/db/queries/work-items/purpose";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

/** The month a template is due for at `now`, or null before its day. */
function recurringWorkPeriod(
	now: Date,
	dayOfMonth: number,
): { key: string; label: string; endsAt: string } | null {
	if (now.getUTCDate() < dayOfMonth) return null;
	const year = now.getUTCFullYear();
	const month = now.getUTCMonth();
	return {
		key: `${year}-${String(month + 1).padStart(2, "0")}`,
		label: `${MONTHS[month]} ${year}`,
		endsAt: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
	};
}

export function recurringWorkIntentId(
	projectId: string,
	templateKey: string,
	periodKey: string,
): string {
	return `recurring:${projectId}:${templateKey}:${periodKey}`;
}

function itemDescription(
	template: RecurringWorkTemplate,
	label: string,
): string | undefined {
	const parts = [
		template.description?.trim(),
		template.doneWhen?.trim() ? `Done when: ${template.doneWhen.trim()}` : "",
	].filter(Boolean);
	return parts.length > 0
		? parts.join("\n\n").replaceAll("{month}", label)
		: undefined;
}

/**
 * Templates saved before Work priorities became low/normal/high/urgent keep
 * the old scale. Map them the way the Work Item migration mapped stored rows.
 */
const LEGACY_PRIORITIES: Record<string, string> = {
	medium: "normal",
	critical: "urgent",
};

function withCurrentPriority(template: unknown): unknown {
	if (!template || typeof template !== "object") return template;
	const { priority } = template as { priority?: unknown };
	return typeof priority === "string" && priority in LEGACY_PRIORITIES
		? { ...template, priority: LEGACY_PRIORITIES[priority] }
		: template;
}

export async function fileRecurringWork(
	db: DbClient,
	now: Date,
): Promise<{ filed: number; existing: number; failed: number }> {
	const counts = { filed: 0, existing: 0, failed: 0 };
	for await (const project of iterateProjectsWithRecurringWork(db)) {
		const stored = (project.metadata as { recurringWork?: unknown } | null)
			?.recurringWork;
		const templates: unknown[] = Array.isArray(stored) ? stored : [];
		// Each template is read on its own: one bad template skips only itself.
		for (const [index, raw] of templates.entries()) {
			const parsed = RecurringWorkTemplateSchema.safeParse(
				withCurrentPriority(raw),
			);
			if (!parsed.success) {
				counts.failed += 1;
				console.warn("[recurring-work] project metadata is invalid", {
					projectId: project.id,
					invalidFields: parsed.error.issues.map((issue) =>
						["recurringWork", index, ...issue.path].join("."),
					),
				});
				continue;
			}
			const template = parsed.data;
			if (!template.enabled) continue;
			const period = recurringWorkPeriod(now, template.dayOfMonth);
			if (!period) continue;
			if (template.firstPeriod && period.key < template.firstPeriod) continue;
			const hasStartOffset =
				template.startMonthOffset !== undefined ||
				template.startDayOffset !== undefined;
			const startMonth = now.getUTCMonth() + (template.startMonthOffset ?? 0);
			const startAt = hasStartOffset
				? new Date(
						Date.UTC(
							now.getUTCFullYear(),
							startMonth,
							1 + (template.startDayOffset ?? 0),
						),
					).toISOString()
				: undefined;
			const expiresAt = new Date(
				Math.min(
					hasStartOffset
						? Date.UTC(now.getUTCFullYear(), startMonth + 1, 1)
						: Date.parse(period.endsAt),
					now.getTime() + WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS,
				),
			).toISOString();
			const sourceIntentId = recurringWorkIntentId(
				project.id,
				template.key,
				period.key,
			);
			try {
				if (
					await getWorkItemBySourceIntentId(db, {
						orgId: project.orgId,
						sourceIntentId,
					})
				) {
					counts.existing += 1;
					continue;
				}
				if (!project.objectiveId && startAt && startAt >= expiresAt) {
					throw new Error(
						"Deferred recurring work needs a project objective when its start exceeds the maintenance window",
					);
				}
				const purpose = await resolveWorkItemPurpose(db, {
					orgId: project.orgId,
					now: now.toISOString(),
					workClass: "maintenance",
					purposeExceptionExpiresAt: expiresAt,
					project: { key: project.key, objectiveId: project.objectiveId },
				});
				await createWorkItem(db, {
					id: crypto.randomUUID(),
					orgId: project.orgId,
					createdBy: { type: "system", id: "recurring-work" },
					title: template.title.replaceAll("{month}", period.label),
					description: itemDescription(template, period.label),
					startAt,
					...(template.workKind ? { workKind: template.workKind } : {}),
					...(template.priority ? { priority: template.priority } : {}),
					...(template.owner
						? {
								accountableOwnerType: template.owner.type,
								accountableOwnerId: template.owner.id,
							}
						: {}),
					objectiveId: purpose.objectiveId ?? undefined,
					workClass: purpose.workClass,
					purposeExceptionExpiresAt:
						purpose.purposeExceptionExpiresAt ?? undefined,
					projectId: project.id,
					sourceIntentId,
					metadata: {
						recurringWork: { templateKey: template.key, period: period.key },
					},
					createdAt: now.toISOString(),
				});
				counts.filed += 1;
			} catch (error) {
				counts.failed += 1;
				console.warn("[recurring-work] could not file the item", {
					projectId: project.id,
					templateKey: template.key,
					period: period.key,
					exception: safeExceptionTopology(error),
				});
			}
		}
	}
	return counts;
}
