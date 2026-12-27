import type { WorkResourceReadGrant } from "@tedix/api-contract/schemas/work-readiness";
import { runReadWithoutFigures } from "@tedix/api-contract/utils/run-billing-figures";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { hasWorkAttemptReadGrant } from "@tedix/db/queries/work-items/admission-specifications";
import { requireWorkspaceCollaboratorAccess } from "../../../services/workspace-collaborator-access";
import { callerReceivesBillingFigures } from "../../orpc-authorization";
import { requireOrgId } from "../../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import {
	getSkillRunForEnvironment,
	publicSkillRun,
} from "../cognitive-skill-runs/shared";
import { mapWorkspace } from "../workspace-mappers";
import { queryDb } from "../workspace-request-context";
import { verifiedExternalAgent } from "../work-items-external-agent-session";
import { cliLedgerOs } from "./work-authorization";

/** Grant validation runs only after a human owner/admin authorizes the Work change. */
export async function assertWorkResourceReadGrants(
	context: BaseContext,
	orgId: string,
	grants: readonly WorkResourceReadGrant[],
) {
	await Promise.all(
		grants.map(async ({ kind, id }) => {
			if (kind === "workspace") {
				const access = await requireWorkspaceCollaboratorAccess(
					context,
					id,
					"sharing.write",
				);
				if (access.canAdminister && access.workspace.organizationId === orgId)
					return;
			} else if (kind === "skill") {
				if (await getSkillEntry(context.db, id, orgId)) return;
			} else if (await getSkillRunForEnvironment(context, id, orgId)) return;
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Grant target is unavailable in this organization",
			);
		}),
	);
}

export const readAttemptResourceProcedure =
	cliLedgerOs.readAttemptResource.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const external = await verifiedExternalAgent(context, orgId);
		if (
			!external ||
			!(await hasWorkAttemptReadGrant(context.db, {
				orgId,
				workItemId: input.id,
				attemptId: input.attemptId,
				principalId: external.executor.id,
				sessionId: external.executor.sessionId,
				resource: input.resource,
				now: new Date().toISOString(),
			}))
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This runner has no live Work Attempt grant for the resource",
			);
		}

		const { kind, id } = input.resource;
		switch (kind) {
			case "skill": {
				const skill = await getSkillEntry(context.db, id, orgId);
				if (skill) return { kind, skill };
				break;
			}
			case "skill_run": {
				const run = await getSkillRunForEnvironment(context, id, orgId);
				if (run) {
					const projected = publicSkillRun(run);
					return {
						kind,
						run: callerReceivesBillingFigures(context)
							? projected
							: runReadWithoutFigures(projected, false),
					};
				}
				break;
			}
			case "workspace": {
				const workspace = await getOsWorkspace(queryDb(context), {
					organizationId: orgId,
					workspaceId: id,
				});
				if (workspace?.status === "active")
					return { kind, workspace: mapWorkspace(workspace) };
				break;
			}
		}
		throw createError(ErrorCodes.NOT_FOUND, "Granted resource is unavailable");
	});
