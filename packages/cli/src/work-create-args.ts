import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkContext } from "./work";
import { isUuid } from "./work-identity";
import { getWorkItem } from "./work-item-read";
import { projectArg } from "./work-list-filters";

/** The owning read enforces organization access; a child stays in its parent's project. */
export async function workParentArgs(
	ctx: WorkContext,
): Promise<Record<string, unknown>> {
	const project = projectArg(ctx.work.project);
	if (ctx.work.parent === undefined) return project;
	const id = ctx.work.parent.trim();
	if (!isUuid(id)) throw new Error("--parent requires the canonical Work UUID");
	const call = await getWorkItem(ctx, id);
	if (call.error)
		throw new Error(`Could not read --parent ${id}: ${call.error.message}`);
	const item =
		isRecord(call.value) && isRecord(call.value.workItem)
			? call.value.workItem
			: call.value;
	if (
		!isRecord(item) ||
		item.id !== id ||
		!(
			item.projectId === null ||
			(typeof item.projectId === "string" && isUuid(item.projectId))
		)
	)
		throw new Error("--parent returned an invalid Work record");
	if (project.projectId && project.projectId !== item.projectId)
		throw new Error("--parent must belong to --project");
	return {
		...(item.projectId ? { projectId: item.projectId } : {}),
		parentWorkItemId: id,
	};
}

export function workOwnerArgs(value: string | undefined) {
	const owner = value?.trim();
	if (!owner) return undefined;
	const match = /^(user|tedi|team|system):(\S+)$/.exec(owner);
	if (!match)
		throw new Error(
			`--owner must be <user|tedi|team|system>:<id>, got "${owner}"`,
		);
	return { accountableOwnerType: match[1], accountableOwnerId: match[2] };
}

/** Purpose-exception classes `create` accepts (objective work uses --objective). */
const CREATE_EXCEPTION_CLASSES = new Set([
	"maintenance",
	"incident",
	"hygiene",
]);
const CREATE_WORK_KINDS = new Set([
	"coding",
	"research",
	"document",
	"design",
	"browser",
	"operations",
	"communication",
	"finance",
	"legal",
	"stewardship",
	"incident",
	"other",
]);

/** Local checks shared by `work create` and `work delegate`, run before any board call. */
export function assertCreateSelectors({
	objective,
	workClass,
	kind,
}: {
	objective?: string;
	workClass?: string;
	kind?: string;
}): void {
	if (objective && workClass) {
		throw new Error(
			"pass either --objective (objective work) or --class (operational exception), not both",
		);
	}
	if (objective && !isUuid(objective)) {
		throw new Error("--objective requires an objective UUID");
	}
	if (workClass && !CREATE_EXCEPTION_CLASSES.has(workClass)) {
		throw new Error(
			`--class must be one of maintenance|incident|hygiene, got "${workClass}"`,
		);
	}
	if (kind && !CREATE_WORK_KINDS.has(kind)) {
		throw new Error(
			`--kind must be one of ${[...CREATE_WORK_KINDS].join("|")}, got "${kind}"`,
		);
	}
}
