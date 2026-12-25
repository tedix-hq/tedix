import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getOsWorkspaceForCollaboration } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { z } from "zod";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { getOsOutput } from "./workspace-output-storage-reads";

const inputSchema = z
	.object({
		workspaceId: z.string().min(1),
		userIds: z.array(z.string().min(1)).min(1).max(32),
		appDraft: z
			.object({
				gadgetId: z.uuid(),
				proposalId: z.uuid(),
				baseRevisionId: z.uuid(),
			})
			.strict()
			.optional(),
		/** A file followed live in the workspace room: it must be in this workspace. */
		outputId: z.uuid().optional(),
	})
	.strict();

/** Only InternalEntrypoint routes here; public HTTP cannot assert a socket identity. */
export async function workspaceSessionAccess(
	request: Request,
	env: Pick<CloudflareEnv, "CORE_STORE">,
) {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	const parsed = inputSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return new Response(null, { status: 400 });
	const database = coreQueryDb(env);
	if (parsed.data.appDraft) {
		const { gadgetId, proposalId, baseRevisionId } = parsed.data.appDraft;
		const workspace = await getOsWorkspaceForCollaboration(database, {
			workspaceId: parsed.data.workspaceId,
		});
		if (!workspace || workspace.status !== "active")
			return Response.json({ roles: {} });
		const [proposal, gadget] = await Promise.all([
			getOsCollaborationProposal(database, {
				organizationId: workspace.organizationId,
				proposalId,
			}),
			getOsGadget(database, {
				organizationId: workspace.organizationId,
				gadgetId,
			}),
		]);
		if (
			!proposal ||
			proposal.workspaceId !== workspace.id ||
			proposal.documentType !== "gadget" ||
			proposal.documentId !== gadgetId ||
			proposal.status !== "open" ||
			proposal.baseRevisionId !== baseRevisionId ||
			!gadget ||
			gadget.workspaceId !== workspace.id ||
			gadget.status !== "active"
		)
			return Response.json({ roles: {} });
	}
	if (parsed.data.outputId) {
		const workspace = await getOsWorkspaceForCollaboration(database, {
			workspaceId: parsed.data.workspaceId,
		});
		const output =
			workspace && workspace.status === "active"
				? await getOsOutput(database, {
						organizationId: workspace.organizationId,
						outputId: parsed.data.outputId,
						workspaceId: workspace.id,
					})
				: undefined;
		if (!output || output.workspaceId !== parsed.data.workspaceId)
			return Response.json({ roles: {} });
	}
	const roles = await Promise.all(
		[...new Set(parsed.data.userIds)].map(
			async (userId) =>
				[
					userId,
					await readWorkspaceSessionRole(
						database,
						parsed.data.workspaceId,
						userId,
					),
				] as const,
		),
	);
	return Response.json({ roles: Object.fromEntries(roles) });
}
