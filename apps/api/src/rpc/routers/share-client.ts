import type { OsClientSharePlanSchema } from "@tedix/api-contract/schemas/os-share-links";
import { base64UrlEncode } from "@tedix/auth/utils";
import {
	createOsShareLinkWithInvitee,
	getScopedOsShareLink,
	listOsShareLinks,
} from "@tedix/db/queries/os-shares";
import { listOsClientShareResponses } from "@tedix/db/queries/os-client-share-responses";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	deriveHkdfHmacKey,
	hmacSha256,
	timingSafeEqual,
} from "@tedix/worker-kit/crypto";
import type { z } from "zod";
import {
	clientSharePlan,
	listClientShareFiles,
	readClientShareFile,
} from "../../lib/os-client-share";
import {
	generateOsSharePublicId,
	generateOsShareToken,
	hashOsShareToken,
} from "../../lib/os-share-redemption";
import { readSharedOutputContent } from "../../lib/os-share-resource-read";
import { stoppedByPrivateWorkspace } from "../../lib/os-share-guest-access";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { assertOsWorkspaceVisible } from "../../services/os-workspace-visibility";
import { requireAudience } from "./share-link-guards";
import {
	authorOs,
	mapShareLink,
	queryDb,
	readOs,
	shareUrlFor,
} from "./share-link-shared";
import { resolveCreator } from "./workspace-request-context";

async function clientShareScope(context: BaseContext, workspaceId: string) {
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	const workspace = await getOsWorkspace(db, { organizationId, workspaceId });
	if (workspace?.status !== "active")
		throw createError(ErrorCodes.NOT_FOUND, "Workspace not found");
	await assertOsWorkspaceVisible(context, workspace);
	const isPrivate = workspace.visibility === "private";
	await requireAudience(context, isPrivate, async () => workspaceId);
	return { db, scope: { organizationId, workspaceId }, isPrivate };
}

/** Binds the exact preview to its workspace and a single grant ID. */
async function reviewProof(
	context: BaseContext,
	workspaceId: string,
	id: string,
	plan: z.infer<typeof OsClientSharePlanSchema>,
) {
	const key = await deriveHkdfHmacKey(
		context.env.SECRETS_MASTER_KEY,
		"tedix-client-share-review:v1",
	);
	return base64UrlEncode(
		await hmacSha256(
			key,
			JSON.stringify([
				requireOrgId(context),
				workspaceId,
				id,
				plan.title,
				plan.recipientEmail,
				plan.files.map(({ id, title, kind, revisionId }) => [
					id,
					title,
					kind,
					revisionId,
				]),
			]),
		),
	);
}

export const clientShareList = readOs.shares.client.list.handler(
	async ({ input, context }) => {
		const { db, scope, isPrivate } = await clientShareScope(
			context,
			input.workspaceId,
		);
		const [files, links, urlFor] = await Promise.all([
			listClientShareFiles(db, scope),
			listOsShareLinks(db, {
				organizationId: scope.organizationId,
				resourceType: "selection",
				resourceId: scope.workspaceId,
			}),
			shareUrlFor(context),
		]);
		const responses = await listOsClientShareResponses(db, {
			organizationId: scope.organizationId,
			shareLinkIds: links.map(({ id }) => id),
		});
		const byShare = Map.groupBy(responses, ({ shareLinkId }) => shareLinkId);
		return {
			files,
			shares: links.flatMap((link) => {
				if (link.revokedAt && !byShare.has(link.id)) return [];
				const plan = clientSharePlan(link);
				return plan
					? [
							{
								responses: (byShare.get(link.id) ?? []).map(
									({ shareLinkId: _shareLinkId, ...response }) => response,
								),
								share: mapShareLink(
									link,
									urlFor,
									plan.title,
									isPrivate &&
										stoppedByPrivateWorkspace(link, { visibility: "private" }),
								),
								plan,
							},
						]
					: [];
			}),
		};
	},
);

export const clientSharePreview = readOs.shares.client.preview.handler(
	async ({ input, context }) => {
		const { db, scope } = await clientShareScope(context, input.workspaceId);
		const outputIds = [...new Set(input.outputIds)];
		const files = await listClientShareFiles(db, scope, outputIds);
		if (files.length !== outputIds.length)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"One or more selected files are unavailable to share",
			);
		const id = crypto.randomUUID();
		const plan = {
			title: input.title,
			recipientEmail: input.recipientEmail,
			files,
		};
		return {
			id,
			plan,
			proof: await reviewProof(context, scope.workspaceId, id, plan),
		};
	},
);

export const clientSharePreviewFile = readOs.shares.client.previewFile.handler(
	async ({ input, context }) => {
		const { db, scope } = await clientShareScope(context, input.workspaceId);
		const file = await readClientShareFile(
			db,
			{ organizationId: scope.organizationId, workspaceId: scope.workspaceId },
			input.outputId,
			input.revisionId,
		);
		if (!file)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"This file changed or is no longer available to share",
			);
		return {
			content: await readSharedOutputContent(file.revision, "anyone_with_link"),
		};
	},
);

export const clientShareCreate = authorOs.shares.client.create.handler(
	async ({ input, context }) => {
		const {
			review: { id, plan, proof },
			workspaceId,
		} = input;
		const { db, scope, isPrivate } = await clientShareScope(
			context,
			workspaceId,
		);
		const { organizationId } = scope;
		if (
			!timingSafeEqual(proof, await reviewProof(context, workspaceId, id, plan))
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Preview the selection again before sharing.",
			);
		const [existing, urlFor] = await Promise.all([
			getScopedOsShareLink(db, { organizationId, shareLinkId: id }),
			shareUrlFor(context),
		]);
		if (existing) {
			if (
				existing.resourceType !== "selection" ||
				existing.revokedAt ||
				existing.disabledAt
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"Preview the selection again to make a new share.",
				);
			return { share: mapShareLink(existing, urlFor, plan.title) };
		}
		const outputIds = plan.files.map(({ id }) => id);
		const available = await listClientShareFiles(db, scope, outputIds);
		const byId = new Map(available.map((file) => [file.id, file]));
		if (
			byId.size !== plan.files.length ||
			plan.files.some((file) => {
				const current = byId.get(file.id);
				return (
					current?.revisionId !== file.revisionId ||
					current.title !== file.title ||
					current.kind !== file.kind
				);
			})
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The file selection changed. Preview it again before sharing.",
			);

		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		const row = await createOsShareLinkWithInvitee(
			db,
			{
				id,
				publicId: generateOsSharePublicId(),
				tokenHash: await hashOsShareToken(generateOsShareToken()),
				organizationId,
				resourceType: "selection",
				resourceId: workspaceId,
				access: "invited",
				role: "viewer",
				revisionMode: "pinned",
				pinnedSnapshot: JSON.stringify(plan),
				standalone: isPrivate ? true : null,
				createdById: creator.id,
				createdByKind: creator.kind,
				createdAt: now,
			},
			{
				id: crypto.randomUUID(),
				email: plan.recipientEmail,
				addedByKind: creator.kind,
				addedById: creator.id,
				addedAt: now,
			},
		);
		return { share: mapShareLink(row, urlFor, plan.title) };
	},
);
