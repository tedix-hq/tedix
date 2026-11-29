import * as z from "zod";

export const WORKSPACE_FILE_MAX_BYTES = 200 * 1024 * 1024;
export const WORKSPACE_FILE_PART_BYTES = 8 * 1024 * 1024;
export const WORKSPACE_FILE_IMAGE_TYPES: readonly string[] = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/avif",
];
export const WORKSPACE_FILE_VIDEO_TYPES: readonly string[] = [
	"video/mp4",
	"video/webm",
	"video/quicktime",
];
const AUDIO_TYPES_BY_EXTENSION: Readonly<Record<string, string>> = {
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	aac: "audio/aac",
	wav: "audio/wav",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	flac: "audio/flac",
};
export const WORKSPACE_FILE_AUDIO_TYPES = [
	...new Set(Object.values(AUDIO_TYPES_BY_EXTENSION)),
	"audio/x-m4a",
	"audio/x-wav",
	"audio/wave",
	"audio/vnd.wave",
	"audio/x-flac",
	"audio/webm",
];

/** Older audio uploads were recorded as octet-stream. The name is only a hint. */
export function workspaceAudioTypeFromFilename(filename: string) {
	const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
	return extension && Object.hasOwn(AUDIO_TYPES_BY_EXTENSION, extension)
		? AUDIO_TYPES_BY_EXTENSION[extension]
		: undefined;
}

export const WorkspaceFileMediaKindSchema = z.enum([
	"image",
	"video",
	"audio",
	"pdf",
]);
export type WorkspaceFileMediaKind = z.infer<
	typeof WorkspaceFileMediaKindSchema
>;

export function workspaceFileMediaKind(
	mimeType: unknown,
	filename = "",
): WorkspaceFileMediaKind | undefined {
	if (typeof mimeType !== "string") return;
	if (mimeType.startsWith("image/")) return "image";
	if (mimeType.startsWith("video/")) return "video";
	if (
		mimeType.startsWith("audio/") ||
		(mimeType === "application/octet-stream" &&
			workspaceAudioTypeFromFilename(filename))
	)
		return "audio";
	if (mimeType === "application/pdf") return "pdf";
}

export const WorkspaceFileReferenceSchema = z.object({
	workspaceId: z.uuid(),
	resourceId: z.uuid(),
});
export const WorkspaceChatFileLocationSchema = z.object({
	conversationId: z.uuid(),
	seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
export const WorkspaceChatFileInputSchema = WorkspaceFileReferenceSchema.extend(
	{
		chat: WorkspaceChatFileLocationSchema,
	},
);

export interface WorkspaceChatAttachmentInput {
	outputId: string;
	chatOnly?: true;
}

export interface WorkspaceChatAttachment extends WorkspaceChatAttachmentInput {
	title: string;
	revision: number;
	revisionId: string;
}

export const WorkspaceFileMetadataSchema = z.object({
	filename: z
		.string()
		.overwrite(
			(name) =>
				name
					.replace(/[\x00-\x1f\x7f-\x9f/\\]/g, "")
					.trim()
					.slice(0, 255)
					.replace(/[\uD800-\uDBFF]$/, "") || "file",
		)
		.trim()
		.min(1)
		.max(255)
		.regex(/^[^\x00-\x1f\x7f/\\]+$/),
	mimeType: z
		.string()
		.max(127)
		.regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/),
	size: z.number().int().min(1).max(WORKSPACE_FILE_MAX_BYTES),
});
export const WorkspaceFilePartSchema = z.object({
	partNumber: z.number().int().min(1).max(25),
	etag: z.string().min(1).max(200),
});

export const WorkspaceFileManifestSchema = WorkspaceFileMetadataSchema.extend({
	organizationId: z.string().min(1),
	workspaceId: z.uuid(),
	resourceId: z.uuid(),
	uploadId: z.string().min(1),
	createdByKind: z.enum(["user", "tedi", "external_agent", "service"]),
	createdById: z.string().min(1),
	createdAt: z.iso.datetime(),
	expiresAt: z.iso.datetime(),
	mimeValidated: z.boolean().optional(),
	chatOnly: z.boolean().optional(),
	chatReady: z.boolean().optional(),
});
export type WorkspaceFileManifest = z.infer<typeof WorkspaceFileManifestSchema>;
export function workspaceFileKey(
	org: string,
	workspace: string,
	resource: string,
) {
	return `workspace-files/${encodeURIComponent(org)}/${workspace}/${resource}`;
}

export type WorkspaceChatFileLocation = z.infer<
	typeof WorkspaceChatFileLocationSchema
>;
export type WorkspaceChatFileInput = z.infer<
	typeof WorkspaceChatFileInputSchema
>;
export type WorkspaceFilePart = z.infer<typeof WorkspaceFilePartSchema>;
export function workspaceFileReadAction(chat?: WorkspaceChatFileLocation) {
	return chat ? `read:chat:${chat.conversationId}:${chat.seq}` : "read";
}
