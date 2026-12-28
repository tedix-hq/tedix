import type { OsGadgetExecutionRow } from "@tedix/db/schema/os-gadget-executions";
import { env } from "cloudflare:workers";
import { readGadgetExecutionBody } from "../../services/os-gadget-execution-body-store";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { workspaceRuntime } from "../../services/workspace-runtime";

export function executionWorkspaceRuntime(context: BaseContext) {
	const runtime = workspaceRuntime(context.env);
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace storage is unavailable",
		);
	return runtime;
}

export async function readWorkspaceExecutionOutput(
	context: BaseContext,
	row: OsGadgetExecutionRow,
) {
	row = await readGadgetExecutionBody(row, env.R2_BUCKET);
	if (!row.workspaceOutputSha256) return row;
	const output = await executionWorkspaceRuntime(
		context,
	).readGadgetExecutionOutput(
		{
			organizationId: row.organizationId,
			workspaceId: row.workspaceId,
		},
		row.id,
		row.workspaceOutputSha256,
	);
	return { ...row, output };
}
