import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	workspaceFileKey,
	workspaceFileReadAction,
	workspaceMediaTypeFromFilename,
} from "@tedix/api-contract/schemas/workspace-files";
import { readWorkspaceFileManifest } from "../../lib/workspace-file-manifest";
import {
	readPublishedWorkspaceFile,
	workspaceFileMimeMatches,
	workspaceFileSignature,
} from "../../lib/workspace-files";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";
import type { BaseContext } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { requireOrgId, withOrg } from "../org-scope";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { requireDerivedRevisionAccess } from "./os-output-access";
import {
	createWorkspaceFileUpload,
	missingWorkspaceFile,
} from "./os-workspace-file-upload";
import {
	prepareChatFileUpload,
	requireChatFile,
} from "./os-workspace-chat-files";
import {
	publishWorkspaceChatFileVersion,
	publishWorkspaceFile,
} from "./os-workspace-file-publish";
import { queryDb } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";

const os = implement(osWorkspacesContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT));
const author = os.use(AUTHZ.osAuthor);
const read = os.use(AUTHZ.osRead);

export const requestFileUpload = author.resources.requestFileUpload.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		return createWorkspaceFileUpload(context, workspace, input);
	},
);

export const confirmFileUpload = author.resources.confirmFileUpload.handler(
	async ({ input, context }) => {
		const started = Date.now();
		const organizationId = requireOrgId(context);
		const [, manifest] = await Promise.all([
			requireWorkspace(context, input.workspaceId),
			readWorkspaceFileManifest(
				context.env,
				organizationId,
				input.workspaceId,
				input.resourceId,
			),
		]);
		context.serverTiming?.push(`file-lookup;dur=${Date.now() - started}`);
		if (!manifest || manifest.chatOnly || manifest.appPhoto)
			missingWorkspaceFile();
		return publishWorkspaceFile(
			context,
			manifest,
			input.document === true,
			input.parts,
			input.folderPath,
		);
	},
);

export const confirmChatFileUpload =
	author.resources.confirmChatFileUpload.handler(async ({ input, context }) => {
		return prepareChatFileUpload(context, input);
	});

/** Asked when a person picks a workspace file for a chat on their own plan. */
export const checkFileForOwnPlan = read.resources.checkFileForOwnPlan.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		return {
			ownPlanMisses: await requireWorkspaceRuntime(context.env).ownPlanMisses(
				{
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
				},
				input.outputId,
			),
		};
	},
);

export const saveChatFile = author.resources.saveChatFile.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const manifest = await requireChatFile(
			context,
			workspace.organizationId,
			input,
		);
		if (input.versionOfOutputId)
			return publishWorkspaceChatFileVersion(
				context,
				manifest,
				input.versionOfOutputId,
			);
		await publishWorkspaceFile(context, manifest, true);
		return { outputId: manifest.resourceId };
	},
);

/** The caller must first check access to the workspace holding the upload. */
export async function requirePublishedFile(
	context: BaseContext,
	organizationId: string,
	workspaceId: string,
	resourceId: string,
) {
	const file = await readPublishedWorkspaceFile(
		context.env,
		queryDb(context),
		organizationId,
		workspaceId,
		resourceId,
	);
	if (!file) missingWorkspaceFile();
	if (file.revision) await requireDerivedRevisionAccess(context, file.revision);
	return file.manifest;
}

/** Used after the native agent-run evidence read has checked Work access. */
export async function readAgentRunWorkspaceFile(
	context: BaseContext,
	workspaceId: string,
	resourceId: string,
) {
	const workspace = await requireWorkspace(context, workspaceId);
	const manifest = await requirePublishedFile(
		context,
		workspace.organizationId,
		workspaceId,
		resourceId,
	);
	return {
		mimeType: manifest.mimeValidated
			? manifest.mimeType
			: "application/octet-stream",
		size: manifest.size,
	};
}

export const getFile = read.resources.getFile
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const organizationId = context.organizationId;
		await requireWorkspace(context, input.workspaceId);
		const { workspaceId, resourceId, chat } = input;
		const manifest = chat
			? await requireChatFile(context, organizationId, {
					workspaceId,
					resourceId,
					chat,
				})
			: await requirePublishedFile(
					context,
					organizationId,
					workspaceId,
					resourceId,
				);
		const exp = Math.floor(Date.now() / 1000) + 300;
		const sig = await workspaceFileSignature(
			context.env.SECRETS_MASTER_KEY,
			workspaceFileReadAction(chat),
			organizationId,
			input.workspaceId,
			input.resourceId,
			exp,
		);
		const query = new URLSearchParams({ exp: String(exp), sig });
		if (chat) {
			query.set("conversation", chat.conversationId);
			query.set("seq", String(chat.seq));
		}
		let mimeType = manifest.mimeValidated
			? manifest.mimeType
			: "application/octet-stream";
		const inferredMime =
			mimeType === "application/octet-stream" &&
			workspaceMediaTypeFromFilename(manifest.filename);
		if (inferredMime) {
			const prefix = await context.env.SKILL_ARTIFACTS.get(
				workspaceFileKey(organizationId, workspaceId, resourceId),
				{ range: { offset: 0, length: Math.min(manifest.size, 512) } },
			);
			if (
				prefix &&
				workspaceFileMimeMatches(
					inferredMime,
					new Uint8Array(await prefix.arrayBuffer()),
				)
			)
				mimeType = inferredMime;
		}
		return {
			filename: manifest.filename,
			mimeType,
			size: manifest.size,
			url: `/api/workspace-files/${encodeURIComponent(organizationId)}/${input.workspaceId}/${input.resourceId}/media?${query}`,
			expiresAt: new Date(exp * 1000).toISOString(),
			...(manifest.source ? { source: manifest.source } : {}),
		};
	});
