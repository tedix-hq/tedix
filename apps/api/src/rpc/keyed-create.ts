import type { BaseContext } from "./orpc";
import { seededUuid } from "./routers/work-items/proposal-start-helpers";

/** The project created for this import, in a namespace separate from keyed project creates. */
export function taskImportProjectId(orgId: string, importId: string) {
	return seededUuid(JSON.stringify(["task-import-project", orgId, importId]));
}

/**
 * The row id a keyed create asks for. The same caller sending the same key gets
 * the same id, so a repeated send finds the first row instead of adding one.
 */
export function keyedRowId(
	context: BaseContext,
	kind: "work-item" | "os-output" | "os-editable-copy" | "project",
	orgId: string,
	idempotencyKey: string,
): Promise<string> {
	return seededUuid(
		JSON.stringify([
			kind,
			orgId,
			context.userId,
			context.tediId,
			context.externalAgentPrincipalId,
			idempotencyKey,
		]),
	);
}
