import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { coreDb } from "@tedix/db/core-store/scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { personContext } from "../person-context";

export async function privateWorkspaceContext(
	env: CloudflareEnv,
	request: {
		organizationId: string;
		workspaceId: string;
		senderSubject: string;
	},
	waitUntil: NonNullable<BaseContext["waitUntil"]>,
) {
	const { organizationId, senderSubject } = request;
	const db = coreDb(env);
	const [workspace, permissions, member] = await Promise.all([
		getOsWorkspace(db, request),
		loadOsWorkspacePermissionRows(db, { ...request, collaborators: false }),
		getMemberByUserId(db, organizationId, senderSubject),
	]);
	if (
		workspace?.status !== "active" ||
		!workspaceOnlyOpenableBy({
			userId: senderSubject,
			workspace,
			edges: permissions.edges,
			links: permissions.links,
		})
	)
		throw forbidden();
	const context = personContext(
		env,
		db,
		organizationId,
		member,
		"https://workspace.internal/work-inbox",
		waitUntil,
	);
	if (!context) throw forbidden();
	return { context, userId: context.userId, db, organizationId };
}

const forbidden = () =>
	createError(
		ErrorCodes.FORBIDDEN,
		"This action is available only in your own private workspace.",
	);
