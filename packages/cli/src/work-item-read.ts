import type { WorkContext } from "./work";
import { isUuid, type BoardError, type BoardResult } from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";

/** Read the comments, ownership, and metadata used by CLI Work commands. */
export async function getWorkItem(
	ctx: WorkContext,
	id: string,
	include: { includeRunState?: true } = {},
): Promise<BoardResult> {
	return boardCall(ctx, "work.get_work_items_by_id", {
		id,
		detail: "full",
		...include,
	});
}

export async function renderWorkItemReadError(
	ctx: WorkContext,
	id: unknown,
	error: BoardError,
	humanLine: string,
	renderEpic = (value: unknown) => console.log(JSON.stringify(value, null, 2)),
): Promise<number> {
	if (
		typeof id === "string" &&
		isUuid(id) &&
		(error.code === "NOT_FOUND" ||
			/^(?:MCP tool error: )?NOT_FOUND:/.test(error.message))
	) {
		const epic = await boardCall(ctx, "work.get_work_case", { caseId: id });
		if (!epic.error) return ok(ctx, epic.value, () => renderEpic(epic.value));
	}
	return fail(ctx, error, humanLine);
}
