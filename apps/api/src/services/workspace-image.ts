import { call } from "@orpc/server";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import {
	WORKSPACE_IMAGE_MAX_BYTES,
	WORKSPACE_IMAGE_MIME_TYPES,
	type WorkspaceGeneratedImage,
	type WorkspaceImageGeneration,
	type WorkspaceSaveImage,
	type WorkspaceSavedImage,
	WorkspaceGenerateImageSchema,
	WorkspaceSaveImageSchema,
} from "@tedix/api-contract/schemas/workspace-image";
import {
	readWorkspaceFileManifest,
	workspaceFileMimeMatches,
} from "../lib/workspace-files";
import { workspaceSenderContext } from "./workspace-sender";

const EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
};

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++)
		bytes[index] = binary.charCodeAt(index);
	return bytes;
}

function fileName(title: string, mimeType: string) {
	const extension = EXTENSIONS[mimeType]!;
	return title.toLowerCase().endsWith(`.${extension}`)
		? title
		: `${title}.${extension}`;
}

type Sender = Awaited<ReturnType<typeof workspaceSenderContext>>["context"];

/**
 * Save picture bytes as a workspace file through the same upload procedures a
 * person's browser uses, so their author access and the file checks apply.
 */
async function saveImage(
	context: Sender,
	request: Omit<WorkspaceSaveImage, "dataBase64">,
	bytes: Uint8Array<ArrayBuffer>,
): Promise<WorkspaceSavedImage> {
	if (bytes.length === 0 || bytes.length > WORKSPACE_IMAGE_MAX_BYTES)
		throw new Error("The picture must be between 1 byte and 5 MiB");
	if (!workspaceFileMimeMatches(request.mimeType, bytes.subarray(0, 512)))
		throw new Error(`These bytes are not a ${request.mimeType} picture`);
	const { requestFileUpload, confirmFileUpload } =
		await import("../rpc/routers/os-workspace-files");
	const filename = fileName(request.title, request.mimeType);
	const upload = await call(
		requestFileUpload,
		{
			workspaceId: request.workspaceId,
			filename,
			mimeType: request.mimeType,
			size: bytes.length,
		},
		{ context },
	);
	const manifest = await readWorkspaceFileManifest(
		context.env,
		request.organizationId,
		request.workspaceId,
		upload.resourceId,
	);
	if (!manifest) throw new Error("The picture upload could not be started");
	const part = await context.env.SKILL_ARTIFACTS.resumeMultipartUpload(
		workspaceFileKey(
			request.organizationId,
			request.workspaceId,
			upload.resourceId,
		),
		manifest.uploadId,
	).uploadPart(1, bytes);
	const saved = await call(
		confirmFileUpload,
		{
			workspaceId: request.workspaceId,
			resourceId: upload.resourceId,
			parts: [{ partNumber: 1, etag: part.etag }],
			document: true,
		},
		{ context },
	);
	return {
		outputId: saved.outputId ?? upload.resourceId,
		title: filename,
		mimeType: request.mimeType,
		size: bytes.length,
	};
}

/** Save the sender's picture bytes as a workspace image file. */
export async function saveWorkspaceImage(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceSavedImage> {
	const { dataBase64, ...request } = WorkspaceSaveImageSchema.parse(input);
	const { context } = await workspaceSenderContext(
		env,
		request,
		"workspace-image",
	);
	return saveImage(context, request, decodeBase64(dataBase64));
}

/**
 * Generate a picture through the skill runtime's Google media route and save
 * it as a workspace image file. The organization's own Google key pays first,
 * else Tedix's Vertex project. Access is checked before the model is paid for.
 */
export async function generateWorkspaceImage(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceSavedImage> {
	const request = WorkspaceGenerateImageSchema.parse(input);
	const { context } = await workspaceSenderContext(
		env,
		request,
		"workspace-image",
	);
	const generation: WorkspaceImageGeneration = {
		organizationId: request.organizationId,
		runId: request.turnId,
		prompt: request.prompt,
		aspectRatio: request.aspectRatio ?? "1:1",
	};
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"X-Service-Binding": "true",
	};
	if (env.PLATFORM_SERVICE_TOKEN)
		headers.Authorization = `Bearer ${env.PLATFORM_SERVICE_TOKEN}`;
	const response = await env.SKILL_RUNTIME.fetch(
		"https://skill-runtime/workspace-image",
		{
			method: "POST",
			headers,
			body: JSON.stringify(generation),
			signal: AbortSignal.timeout(120_000),
		},
	);
	const body = (await response.json().catch(() => null)) as
		| (Partial<WorkspaceGeneratedImage> & { error?: string; message?: string })
		| null;
	if (!response.ok || !body?.dataBase64 || !body.mimeType || !body.model)
		throw new Error(
			body?.message ??
				body?.error ??
				`Picture generation failed (${response.status}).`,
		);
	const mimeType = body.mimeType === "image/jpg" ? "image/jpeg" : body.mimeType;
	if (!(WORKSPACE_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType))
		throw new Error(`The image model returned an unsupported ${mimeType}`);
	const saved = await saveImage(
		context,
		{ ...request, mimeType: mimeType as WorkspaceSaveImage["mimeType"] },
		decodeBase64(body.dataBase64),
	);
	return { ...saved, model: body.model };
}
