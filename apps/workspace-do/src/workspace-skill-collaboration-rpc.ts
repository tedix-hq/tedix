import { requireWorkspaceScope } from "@tedix/db/tenant-store/router";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceStub } from "./workspace-service-stubs";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { withWorkspaceCoreStore } from "./core-store";
import type {
	SkillCollaborationMoveAction,
	SkillCollaborationMoveReport,
	SkillCollaborationWorkspaceParity,
} from "./workspace-skill-collaboration-parity";

function summarizeSkillCollaborationParity(
	workspaces: readonly SkillCollaborationMoveReport[],
) {
	return Promise.all(
		(workspaces[0]?.tables ?? []).map(async ({ table }, i) => {
			const rows = workspaces.map((w) => w.tables[i]!);
			return {
				table,
				coreRows: rows.reduce((n, t) => n + t.coreRows, 0),
				ownerRows: rows.reduce((n, t) => n + t.ownerRows, 0),
				coreSha256: await sha256Hex(rows.map((t) => t.coreSha256).join("\n")),
				ownerSha256: await sha256Hex(rows.map((t) => t.ownerSha256).join("\n")),
				match: rows.every((t) => t.match),
			};
		}),
	);
}

/** Internal binding only. The caller must authorize and audit the operator and scope. */
export async function reportWorkspaceSkillCollaborationParity(
	env: WorkspaceEnv,
	requested: WorkspaceScope,
	operatorId: string,
): Promise<SkillCollaborationWorkspaceParity> {
	if (!operatorId?.trim())
		throw new Error("A skill collaboration parity report names its operator");
	const scope = requireWorkspaceScope(requested);
	try {
		return await workspaceStub(
			env,
			scope,
		).reportWorkspaceSkillCollaborationParity(scope);
	} catch {
		// Remote and database errors can carry row values or query arguments.
		return { ...scope, status: "unavailable" };
	}
}

/** Totals and digests cover only the workspaces successfully compared. */
export async function reportOrganizationSkillCollaborationParity(
	env: WorkspaceEnv,
	ctx: ExecutionContext,
	organizationId: string,
	operatorId: string,
) {
	if (!operatorId?.trim())
		throw new Error("A skill collaboration parity report names its operator");
	if (!organizationId?.trim())
		throw new Error(
			"A skill collaboration parity report names one organization",
		);
	const { listSkillCollaborationPilotWorkspaceIds } =
		await import("@tedix/db/queries/os-workspaces/skill-collaboration");
	const { SkillCollaborationPilotLimitError } =
		await import("@tedix/db/queries/os-workspaces/skill-collaboration-rpc");
	let inventory: "complete" | "workspace_limit_exceeded" | "unavailable" =
		"complete";
	let workspaceIds: string[] = [];
	try {
		workspaceIds = await withWorkspaceCoreStore(env, ctx, () =>
			listSkillCollaborationPilotWorkspaceIds(coreQueryDb(env), organizationId),
		);
	} catch (error) {
		inventory =
			error instanceof SkillCollaborationPilotLimitError
				? "workspace_limit_exceeded"
				: "unavailable";
	}
	const workspaces: SkillCollaborationWorkspaceParity[] = [];
	const compared: SkillCollaborationMoveReport[] = [];
	for (const workspaceId of workspaceIds) {
		const report = await reportWorkspaceSkillCollaborationParity(
			env,
			{ organizationId, workspaceId },
			operatorId,
		);
		workspaces.push(report);
		if (report.status === "compared") compared.push(report);
	}
	const complete =
		inventory === "complete" && compared.length === workspaces.length;
	return {
		organizationId,
		coverage: { inventory, complete, compared: compared.length },
		parity: complete && compared.length > 0 && compared.every((w) => w.parity),
		tables: await summarizeSkillCollaborationParity(compared),
		workspaces,
	};
}

/**
 * Operator port for the skill collaboration pilot over every workspace of
 * one organization: per-workspace reports plus per-table totals and an
 * organization content hash. `import` requires the organization itself in
 * `WORKSPACE_SKILL_COLLABORATION_PILOT`.
 */
export async function moveOrganizationSkillCollaboration(
	env: WorkspaceEnv,
	ctx: ExecutionContext,
	organizationId: string,
	action: SkillCollaborationMoveAction,
	operatorId: string,
) {
	if (
		action === "import" &&
		env.WORKSPACE_SKILL_COLLABORATION_PILOT !== organizationId
	)
		throw new Error(
			"This organization is not selected for the skill collaboration pilot",
		);
	const { listSkillCollaborationPilotWorkspaceIds } =
		await import("@tedix/db/queries/os-workspaces/skill-collaboration");
	const workspaceIds = await withWorkspaceCoreStore(env, ctx, () =>
		listSkillCollaborationPilotWorkspaceIds(coreQueryDb(env), organizationId),
	);
	const workspaces: SkillCollaborationMoveReport[] = [];
	for (const workspaceId of workspaceIds) {
		const scope = { organizationId, workspaceId };
		workspaces.push(
			await workspaceStub(env, scope).moveWorkspaceSkillCollaboration(
				scope,
				action,
				operatorId,
			),
		);
	}
	return {
		organizationId,
		action,
		parity: workspaces.every((w) => w.parity),
		tables: await summarizeSkillCollaborationParity(workspaces),
		workspaces,
	};
}
