import type { OsGadgetExecutionRow } from "@tedix/db/schema/os-gadget-executions";
import { env } from "cloudflare:workers";
import { readGadgetExecutionBody } from "../../services/os-gadget-execution-body-store";
import { createError, ErrorCodes, type BaseContext } from "../orpc";

type ExecutionWorkspaceScope = Pick<
	OsGadgetExecutionRow,
	"organizationId" | "workspaceId"
>;

export function executionWorkspaceRuntime(context: BaseContext) {
	const { WORKSPACE_RUNTIME: runtime } = context.env as unknown as {
		WORKSPACE_RUNTIME?: {
			archiveDetachedGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				output: string | null,
				sha256: string,
			): Promise<string>;
			copyGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				output: string,
			): Promise<{ executionId: string; sha256: string; bytes: number }>;
			readGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				sha256: string,
			): Promise<string>;
		};
	};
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
