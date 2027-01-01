import {
	TASK_FILE_READ_ACTION,
	WorkspaceChatFileLocationSchema,
	workspaceFileReadAction,
	workspaceFileKey,
} from "@tedix/api-contract/schemas/workspace-files";
import { createRouterClient, ORPCError } from "@orpc/server";
import { createContext, type BaseContext } from "../rpc/orpc";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	getFile,
	readAgentRunWorkspaceFile,
} from "../rpc/routers/os-workspace-files";
import { getTaskFileProcedure } from "../rpc/routers/work-items/task-files";
import { readWorkspaceFileManifest } from "./workspace-file-manifest";
import {
	verifyWorkspaceFileSignature,
	workspaceFileMimeMatches,
	workspaceFilePartSize,
	storeWorkspaceFilePart,
	streamWorkspaceFile,
} from "./workspace-files";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";

/** Up to the size an evidence preview carries inline (see WorkEvidencePreviewSchema). */
const IMAGE_PREVIEW_BYTES = 512 * 1024;

/**
 * A PNG, JPEG or WebP workspace file as an inline evidence preview, such as a
 * before-screenshot a Check compares with the live page. Opening it runs the
 * same access check as opening the file itself.
 */
export async function previewWorkspaceFileImage(
	context: BaseContext,
	params: { canonicalUri: string; workspaceId: string; resourceId: string },
	agentRunScreenshot?: true,
) {
	const unavailable = (reason: string) =>
		({ status: "unavailable", reason }) as const;
	let file;
	try {
		const { workspaceId, resourceId } = params;
		file = agentRunScreenshot
			? await readAgentRunWorkspaceFile(context, workspaceId, resourceId)
			: await createRouterClient(getFile, { context })({
					workspaceId,
					resourceId,
				});
	} catch (error) {
		if (error instanceof ORPCError) return unavailable("not_found");
		throw error;
	}
	const mediaType = file.mimeType.split(";")[0]!;
	if (!/^image\/(?:png|jpeg|webp)$/.test(mediaType))
		return unavailable("unsupported_media_type");
	if (file.size > IMAGE_PREVIEW_BYTES) return unavailable("body_too_large");
	const object = await context.env.SKILL_ARTIFACTS.get(
		workspaceFileKey(
			context.organizationId!,
			params.workspaceId,
			params.resourceId,
		),
	);
	if (!object) return unavailable("body_unavailable");
	if (object.size > IMAGE_PREVIEW_BYTES) return unavailable("body_too_large");
	const bytes = new Uint8Array(await object.arrayBuffer());
	if (bytes.byteLength > IMAGE_PREVIEW_BYTES)
		return unavailable("body_too_large");
	if (!workspaceFileMimeMatches(mediaType, bytes))
		return unavailable("media_type_mismatch");
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return {
		status: "available",
		canonicalUri: params.canonicalUri,
		mediaType,
		digest: await sha256Hex(bytes),
		text: "",
		truncated: false,
		imageDataUrl: `data:${mediaType};base64,${btoa(binary)}`,
	} as const;
}

/** Binary upload is bounded per part and never enters the RPC/base64 path. */
export async function uploadWorkspaceFilePart(
	request: Request,
	env: CloudflareEnv,
	params: {
		organizationId: string;
		workspaceId: string;
		resourceId: string;
		partNumber: string;
	},
) {
	const { organizationId: org, workspaceId, resourceId } = params;
	const part = Number(params.partNumber);
	if (
		!(await verifyWorkspaceFileSignature(
			env.SECRETS_MASTER_KEY,
			`upload:${part}`,
			org,
			workspaceId,
			resourceId,
			new URL(request.url),
		))
	)
		return new Response(
			"This upload URL is invalid or has expired. Request a new upload URL.",
			{ status: 403 },
		);
	const manifest = await readWorkspaceFileManifest(
		env,
		org,
		workspaceId,
		resourceId,
	);
	if (!manifest || Date.parse(manifest.expiresAt) <= Date.now())
		return new Response(
			"This upload has expired or is no longer available. Request a new upload URL.",
			{ status: 410 },
		);
	if (manifest.taskFile) {
		if (!(await getWorkItemById(coreQueryDb(env), workspaceId, org)))
			return new Response("The task for this upload is unavailable.", {
				status: 404,
			});
	} else if (
		(
			await getOsWorkspace(coreQueryDb(env), {
				organizationId: org,
				workspaceId,
			})
		)?.status !== "active"
	)
		return new Response(
			"The workspace for this upload is unavailable. Check workspace access and request a new upload URL.",
			{ status: 404 },
		);
	const size = workspaceFilePartSize(manifest.size, part);
	if (size === null || !request.body)
		return new Response(
			size === null
				? "This file part is invalid. Retry the correct part from the upload instructions."
				: `This file part has no data. Retry this part with exactly ${size} bytes.`,
			{ status: 400 },
		);
	const declared = request.headers.get("Content-Length");
	if (declared !== null && Number(declared) !== size)
		return new Response(
			`This file part must contain exactly ${size} bytes. Retry this part with the correct data.`,
			{ status: 400 },
		);
	const reader = request.body.getReader();
	const bytes = new Uint8Array(size);
	let offset = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (offset + value.length > size) {
			await reader.cancel();
			return new Response(
				`This file part exceeds the expected ${size} bytes. Retry this part with the correct data.`,
				{ status: 413 },
			);
		}
		bytes.set(value, offset);
		offset += value.length;
	}
	if (offset !== size)
		return new Response(
			`This file part is incomplete; expected ${size} bytes. Retry this part with all its data.`,
			{ status: 400 },
		);
	const receipt = await storeWorkspaceFilePart(env, manifest, part, bytes);
	if (!receipt)
		return new Response("This upload already holds different data.", {
			status: 409,
		});
	return Response.json(receipt, {
		headers: {
			"Cache-Control": "private, no-store",
			ETag: `"${receipt.etag}"`,
		},
	});
}

export async function serveWorkspaceFile(
	request: Request,
	env: CloudflareEnv,
	params: { organizationId: string; workspaceId: string; resourceId: string },
) {
	try {
		const { organizationId: org, workspaceId, resourceId } = params;
		const url = new URL(request.url);
		const task = url.searchParams.has("task");
		const conversationId = url.searchParams.get("conversation");
		const seq = url.searchParams.get("seq");
		const chat =
			conversationId !== null || seq !== null
				? WorkspaceChatFileLocationSchema.safeParse({
						conversationId,
						seq: Number(seq),
					})
				: undefined;
		if (chat && !chat.success)
			return new Response("Not found", { status: 404 });
		// Task links can be shared as ordinary authenticated resource URLs.
		const taskLink =
			task &&
			!chat &&
			!url.searchParams.has("exp") &&
			!url.searchParams.has("sig");
		if (
			!taskLink &&
			!(await verifyWorkspaceFileSignature(
				env.SECRETS_MASTER_KEY,
				task ? TASK_FILE_READ_ACTION : workspaceFileReadAction(chat?.data),
				org,
				workspaceId,
				resourceId,
				url,
			))
		)
			return new Response("Invalid or expired file URL", { status: 403 });
		// The ordinary API auth middleware rechecks membership, tenant host and task or private-workspace visibility on EVERY range/read.
		const context = createContext(request, env);
		const file = task
			? await createRouterClient(getTaskFileProcedure, { context })({
					workItemId: workspaceId,
					fileId: resourceId,
				})
			: await createRouterClient(getFile, { context })({
					workspaceId,
					resourceId,
					...(chat?.data ? { chat: chat.data } : {}),
				});
		if (new URL(file.url, request.url).pathname !== `/api${url.pathname}`)
			return new Response("Not found", { status: 404 });
		return streamWorkspaceFile(request, env, {
			key: workspaceFileKey(org, workspaceId, resourceId),
			...file,
		});
	} catch (error) {
		if (error instanceof ORPCError)
			return new Response("File unavailable", {
				status: error.code === "UNAUTHORIZED" ? 401 : 404,
			});
		throw error;
	}
}
