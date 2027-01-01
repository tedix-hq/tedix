import { getOsShareCreatorName } from "@tedix/db/queries/os-share-guests";
import {
	sharedFileRole,
	shareableOutputRevision,
} from "../lib/os-share-guest-access";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getOsWorkspaceForCollaboration } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { z } from "zod";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { getOsOutput } from "./workspace-output-storage-reads";
import {
	getMemberAccessByUserId,
	getMemberNameByUserId,
} from "@tedix/db/queries/member-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";

const userIdsSchema = z.array(z.string().min(1)).min(1).max(32);

const taskInputSchema = z.strictObject({
	task: z.strictObject({
		organizationId: z.string().min(1),
		workItemId: z.uuid(),
	}),
	userIds: userIdsSchema,
	includeNames: z.boolean().optional(),
});

const inputSchema = z
	.object({
		workspaceId: z.string().min(1),
		userIds: userIdsSchema,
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
		document: z
			.object({ organizationId: z.string().min(1), outputId: z.uuid() })
			.strict()
			.optional(),
		includeNames: z.boolean().optional(),
	})
	.strict()
	.refine((value) => !value.document || (!value.outputId && !value.appDraft));

/** Only InternalEntrypoint routes here; public HTTP cannot assert a socket identity. */
export async function workspaceSessionAccess(
	request: Request,
	env: Pick<CloudflareEnv, "CORE_STORE">,
) {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	const input = await request.json().catch(() => null);
	const task = taskInputSchema.safeParse(input);
	if (task.success) return taskSessionAccess(coreQueryDb(env), task.data);
	const parsed = inputSchema.safeParse(input);
	if (!parsed.success) return new Response(null, { status: 400 });
	const database = coreQueryDb(env);
	if (parsed.data.document)
		return documentSessionAccess(database, parsed.data, parsed.data.document);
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

async function taskSessionAccess(
	db: ReturnType<typeof coreQueryDb>,
	{
		task: { organizationId, workItemId },
		userIds,
		includeNames,
	}: z.infer<typeof taskInputSchema>,
): Promise<Response> {
	const item = await getWorkItemById(db, workItemId, organizationId);
	if (
		item?.orgId !== organizationId ||
		(item.disposition !== "proposed" && item.disposition !== "accepted")
	)
		return Response.json({ roles: {} });
	const { canShowSpecificationEditor } =
		await import("../rpc/routers/work-items/specification-policy");
	const editors = await Promise.all(
		[...new Set(userIds)].map(async (subject) => {
			const member = await getMemberAccessByUserId(db, organizationId, subject);
			if (
				member?.status !== "active" ||
				member.kind !== "human" ||
				!member.userId ||
				!(await canShowSpecificationEditor(db, item, {
					role: member.role,
					userId: member.userId,
				}))
			)
				return null;
			const name = includeNames
				? await getMemberNameByUserId(db, organizationId, subject)
				: null;
			return { subject, name };
		}),
	);
	const admitted = editors.filter((editor) => editor !== null);
	return Response.json({
		roles: Object.fromEntries(
			admitted.map(({ subject }) => [subject, "build"]),
		),
		...(includeNames && {
			names: Object.fromEntries(
				admitted.map(({ subject, name }) => [subject, name]),
			),
		}),
	});
}

async function documentSessionAccess(
	database: ReturnType<typeof coreQueryDb>,
	input: z.infer<typeof inputSchema>,
	document: { organizationId: string; outputId: string },
): Promise<Response> {
	const { organizationId, outputId } = document;
	const { workspaceId, userIds, includeNames } = input;
	const workspace = await getOsWorkspaceForCollaboration(database, {
		workspaceId,
	});
	if (
		workspace?.status !== "active" ||
		workspace.organizationId !== organizationId
	)
		return Response.json({ roles: {} });
	const output = await getOsOutput(database, {
		organizationId,
		workspaceId,
		outputId,
	});
	if (output?.kind !== "document" || output.status !== "active")
		return Response.json({ roles: {} });
	const shared = () =>
		shareableOutputRevision(
			database,
			{ organizationId, workspaceId },
			outputId,
			"metadata",
		);
	let shareable: ReturnType<typeof shared> | undefined;
	const editors = await Promise.all(
		[...new Set(userIds)].map(async (userId) => {
			const workspaceRole = await readWorkspaceSessionRole(
				database,
				workspaceId,
				userId,
			);
			if (workspaceRole !== "build") {
				const role = await sharedFileRole(database, {
					organizationId,
					outputId,
					userId,
				});
				if (role !== "edit" || !(await (shareable ??= shared()))) return null;
			}
			const name = includeNames
				? await getOsShareCreatorName(
						database,
						{ organizationId, createdByKind: "user", createdById: userId },
						{ personOnly: true },
					)
				: null;
			return { userId, name };
		}),
	);
	const admitted = editors.filter((editor) => editor !== null);
	return Response.json({
		roles: Object.fromEntries(admitted.map(({ userId }) => [userId, "build"])),
		...(includeNames &&
			admitted.length > 0 && {
				names: Object.fromEntries(
					admitted.map(({ userId, name }) => [userId, name]),
				),
			}),
	});
}
