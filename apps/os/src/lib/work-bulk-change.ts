import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { z } from "zod";
import { osApi } from "@/lib/api";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { workCalendarDay } from "@/lib/work-detail";
import { germanCopy } from "@/shared/os-copy-de";

export type BulkTask = z.infer<typeof WorkItemListRowSchema>;
export type BulkAction =
	| "owner"
	| "due"
	| "priority"
	| "size"
	| "project"
	| "group";
export type BulkDestination = { value: string; label: string };
/** What the server says the signed-in member may do with one task. */
export type BulkAccess = { canEditDetails?: boolean; canMoveDates?: boolean };
type Update = Omit<
	Parameters<typeof osApi.workItems.updateSpecification>[0],
	"id" | "expectedWorkItemVersion"
>;
export type BulkFailure = { id: string; title: string; message: string };
export type BulkChanged = {
	id: string;
	title: string;
	/** The version our change produced; Undo only writes over exactly this. */
	version: number;
	previous: Update;
};
export type Batch = {
	action: BulkAction;
	destination: BulkDestination;
	source: string;
	items: BulkTask[];
};

/** Why this person cannot change this field on this task, or "" if they can. */
export function bulkSkipReason(
	item: BulkTask,
	action: BulkAction,
	canManage: boolean,
	access: BulkAccess | undefined,
): string {
	if (item.disposition === "completed" || item.disposition === "cancelled")
		return germanCopy(
			"Finished tasks can’t be changed",
			"Erledigte Aufgaben lassen sich nicht ändern",
		);
	if (canManage) return "";
	if (action !== "priority" && action !== "due")
		return germanCopy(
			"Only an owner or admin can change this",
			"Nur Inhaber oder Admins können das ändern",
		);
	if (!access?.canEditDetails)
		return germanCopy(
			"You can’t edit this task",
			"Du darfst diese Aufgabe nicht bearbeiten",
		);
	if (action === "due" && !access.canMoveDates)
		return germanCopy(
			"Only the person doing it, an owner or an admin can change its date",
			"Das Datum können nur die ausführende Person, Inhaber oder Admins ändern",
		);
	return "";
}

export const taskSize = (item: BulkTask): string => {
	const size = item.metadata?.size;
	return typeof size === "string" ? size : "";
};

export function bulkUnchanged(
	item: BulkTask,
	action: BulkAction,
	value: string,
): boolean {
	if (action === "owner")
		return (
			item.accountableOwnerType === "user" && item.accountableOwnerId === value
		);
	if (action === "due") return workCalendarDay(item.dueDate) === value;
	if (action === "priority") return item.priority === value;
	if (action === "size") return taskSize(item) === value;
	return action === "project" && item.projectId === value;
}

function change(
	item: BulkTask,
	action: Exclude<BulkAction, "group">,
	value: string,
): { next: Update; previous?: Update } {
	if (action === "owner")
		return {
			next: { accountableOwnerType: "user", accountableOwnerId: value },
			previous: {
				accountableOwnerType: item.accountableOwnerType,
				accountableOwnerId: item.accountableOwnerId,
			},
		};
	if (action === "due")
		return {
			next: { dueDate: value || null },
			previous: { dueDate: item.dueDate },
		};
	if (action === "priority")
		return {
			next: { priority: value as WorkItem["priority"] },
			previous: { priority: item.priority },
		};
	if (action === "size")
		return {
			next: { planning: { size: (value || null) as "small" | null } },
			previous: {
				planning: { size: (taskSize(item) || null) as "small" | null },
			},
		};
	return { next: { projectId: value } };
}

function failureMessage(error: unknown, stale: string, fallback: string) {
	const data = (error as { data?: { currentWorkItemVersion?: number } } | null)
		?.data;
	return isConflictError(error) && data?.currentWorkItemVersion
		? stale
		: [fallback, errorMessage(error, "")].filter(Boolean).join(" ");
}

/** Changes each task on its own, fenced on the version the person selected. */
export async function applyBulkChange({
	action,
	destination,
	source,
	items,
}: Batch) {
	const changed: BulkChanged[] = [];
	const failures: BulkFailure[] = [];
	let applied = 0;
	for (const item of items) {
		let failure = germanCopy(
			"The change could not be confirmed.",
			"Die Änderung ließ sich nicht bestätigen.",
		);
		try {
			if (action === "group") {
				const previous = source === "current" ? item.epics?.[0]?.id : source;
				const { workItem, epics } = await osApi.workItems.getById({
					id: item.id,
				});
				const memberships = new Set(epics.map((group) => group.id));
				if (
					workItem.version !== item.version ||
					memberships.size !== (item.epics?.length ?? 0) ||
					item.epics?.some((group) => !memberships.has(group.id))
				) {
					throw new Error(
						germanCopy(
							"The task or its groups changed. Select it again to review the latest details.",
							"Die Aufgabe oder ihre Gruppen wurden geändert. Wähle sie erneut aus.",
						),
					);
				}
				if (!memberships.has(destination.value)) {
					await osApi.workItems.attachCaseWorkItem({
						caseId: destination.value,
						workItemId: item.id,
					});
				}
				if (previous && previous !== destination.value) {
					failure = germanCopy(
						`Task is in ${destination.label}. Removing it from the previous group could not be confirmed.`,
						`Die Aufgabe ist in ${destination.label}. Ob sie aus der alten Gruppe entfernt wurde, ist unbestätigt.`,
					);
					await osApi.workItems.detachCaseWorkItem({
						caseId: previous,
						workItemId: item.id,
					});
				}
			} else {
				const { next, previous } = change(item, action, destination.value);
				const saved = await osApi.workItems.updateSpecification({
					id: item.id,
					expectedWorkItemVersion: item.version,
					...next,
				});
				if (previous)
					changed.push({
						id: item.id,
						title: item.title,
						version: saved.version,
						previous,
					});
			}
			applied += 1;
		} catch (error) {
			failures.push({
				id: item.id,
				title: item.title,
				message: failureMessage(
					error,
					germanCopy(
						"Someone changed it after you selected it, so it was left as it is.",
						"Sie wurde nach deiner Auswahl geändert und blieb deshalb unverändert.",
					),
					failure,
				),
			});
		}
	}
	return { applied, changed, failures };
}

/** Puts earlier values back, leaving any task that was edited since. */
export async function undoBulkChange(changed: BulkChanged[]) {
	const failures: BulkFailure[] = [];
	for (const { id, title, version, previous } of changed) {
		try {
			await osApi.workItems.updateSpecification({
				id,
				expectedWorkItemVersion: version,
				...previous,
			});
		} catch (error) {
			failures.push({
				id,
				title,
				message: failureMessage(
					error,
					germanCopy(
						"It was edited after your change, so it was left as it is.",
						"Sie wurde nach deiner Änderung bearbeitet und blieb deshalb so.",
					),
					germanCopy(
						"Undo could not be confirmed.",
						"Das Rückgängigmachen ließ sich nicht bestätigen.",
					),
				),
			});
		}
	}
	return { restored: changed.length - failures.length, failures };
}
