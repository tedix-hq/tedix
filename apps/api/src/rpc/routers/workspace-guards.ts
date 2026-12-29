import { ORPCError } from "@orpc/server";
import { getOsBlueprint } from "@tedix/db/queries/os-workspaces/blueprints";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsBlueprintRow } from "@tedix/db/schema/os-blueprints";
import type { OsGadgetRow } from "@tedix/db/schema/os-gadgets";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import { sharedFileRole } from "../../lib/os-share-guest-access";
import {
	assertOsWorkspaceChildVisible,
	assertOsWorkspaceVisible,
} from "../../services/os-workspace-visibility";
import {
	authorizeWorkflowOutput,
	canAttemptWorkflowOutputAccess,
	type WorkflowOutputOperation,
} from "../../services/os-workflow-output-access";
import {
	getOsOutput,
	getOsOutputInWorkspace,
} from "../../services/workspace-output-storage-reads";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { queryDb } from "./workspace-request-context";

/** Fetch a workspace with the caller's organization bound into the predicate. */
export async function requireWorkspace(
	context: BaseContext,
	workspaceId: string,
	message = "OS workspace not found",
): Promise<OsWorkspaceRow> {
	const organizationId = requireOrgId(context);
	const workspace = await getOsWorkspace(queryDb(context), {
		organizationId,
		workspaceId,
	});
	if (!workspace) {
		throw createError(ErrorCodes.NOT_FOUND, message);
	}
	await assertOsWorkspaceVisible(context, workspace, message);
	return workspace;
}

/** Reserved source intent prefix for tasks added directly to a workspace. */
export function workspaceTaskIntentPrefix(workspaceId: string): string {
	return `workspace:${workspaceId}:task:`;
}

/** Fetch a gadget org-scoped, then pin it to the workspace named in the path. */
export async function requireGadget(
	context: BaseContext,
	workspaceId: string,
	gadgetId: string,
): Promise<OsGadgetRow> {
	const organizationId = requireOrgId(context);
	const gadget = await getOsGadget(queryDb(context), {
		organizationId,
		gadgetId,
	});
	if (!gadget || gadget.workspaceId !== workspaceId) {
		throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
	}
	await assertOsWorkspaceChildVisible(
		context,
		organizationId,
		gadget.workspaceId,
		"OS app not found",
	);
	return gadget;
}

export async function requireBlueprint(
	context: BaseContext,
	blueprintId: string,
): Promise<OsBlueprintRow> {
	const organizationId = requireOrgId(context);
	const blueprint = await getOsBlueprint(queryDb(context), {
		organizationId,
		blueprintId,
	});
	if (!blueprint) {
		throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
	}
	return blueprint;
}

/**
 * One message for an Output that is missing, archived out of reach, moved to a
 * workspace the caller cannot read, or unreadable. It is deliberately the same
 * for all of them: a different message would let a caller probe which Output
 * ids exist in workspaces they cannot see.
 */
export const OS_OUTPUT_NOT_FOUND_MESSAGE =
	"OS output not found. It may be archived, moved to a workspace you cannot read, or never have existed in this organization; the server does not say which. Call list_os_outputs with a workspaceId to list the Outputs you can read, and use an id from that result rather than one from an earlier run.";

/** Fetch an output with the caller's organization bound into the predicate. */
export async function requireOutput(
	context: BaseContext,
	outputId: string,
	operation?: WorkflowOutputOperation,
	workspaceId?: string,
): Promise<OsOutputRow> {
	const organizationId = requireOrgId(context);
	if (workspaceId) {
		const missing = () =>
			createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
		if (
			context.workspaceFileSourceId &&
			context.workspaceFileSourceId !== workspaceId
		)
			throw missing();
		if (operation && canAttemptWorkflowOutputAccess(context)) {
			const granted = await getOsOutput(queryDb(context), {
				organizationId,
				outputId,
				workspaceId,
			});
			if (
				granted?.workspaceId === workspaceId &&
				(await authorizeWorkflowOutput(context, granted, operation).catch(
					(error: unknown) => {
						if (
							error instanceof ORPCError &&
							error.code === ErrorCodes.FORBIDDEN
						)
							return false;
						throw error;
					},
				))
			)
				return granted;
		}
		await requireWorkspace(context, workspaceId, OS_OUTPUT_NOT_FOUND_MESSAGE);
		const output = await getOsOutputInWorkspace(
			queryDb(context),
			{ organizationId, workspaceId },
			outputId,
		);
		if (output?.workspaceId !== workspaceId) throw missing();
		return output;
	}
	const output = await getOsOutput(queryDb(context), {
		organizationId,
		outputId,
		workspaceId: context.workspaceFileSourceId,
	});
	if (!output) {
		throw createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
	}
	if (operation && (await authorizeWorkflowOutput(context, output, operation)))
		return output;
	await assertOsWorkspaceChildVisible(
		context,
		organizationId,
		output.workspaceId,
		OS_OUTPUT_NOT_FOUND_MESSAGE,
	);
	return output;
}

/**
 * `requireOutput`, also for a person who was given this one file by name and
 * may not open its workspace. Only operations on the file itself call it.
 */
export async function requireSharedOutput(
	context: BaseContext,
	outputId: string,
	need: "comment" | "edit",
	...rest: [operation?: WorkflowOutputOperation, workspaceId?: string]
): Promise<OsOutputRow> {
	try {
		return await requireOutput(context, outputId, ...rest);
	} catch (error) {
		const userId = context.authType === "user" ? context.user?.sub : undefined;
		if (
			!userId ||
			context.workspaceFileSourceId ||
			!(error instanceof ORPCError) ||
			error.code !== ErrorCodes.NOT_FOUND
		)
			throw error;
		const db = queryDb(context);
		const organizationId = requireOrgId(context);
		const role = await sharedFileRole(db, { organizationId, outputId, userId });
		if (role !== "edit" && role !== need) throw error;
		const output = await getOsOutput(db, { organizationId, outputId });
		if (output?.status !== "active") throw error;
		return output;
	}
}
