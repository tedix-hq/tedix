import * as z from "zod";
import {
	isTextFile,
	workspaceFileTextFormat,
} from "../utils/workspace-file-text";

export const WORKSPACE_FILE_MAX_BYTES = 200 * 1024 * 1024;
export const WORKSPACE_FILE_PART_BYTES = 8 * 1024 * 1024;
export const WORKSPACE_FILE_IMAGE_TYPES: readonly string[] = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/avif",
];
const VIDEO_TYPES_BY_EXTENSION = {
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
};
export const WORKSPACE_FILE_VIDEO_TYPES: readonly string[] = Object.values(
	VIDEO_TYPES_BY_EXTENSION,
);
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

const MEDIA_TYPES_BY_EXTENSION: Readonly<Record<string, string>> = {
	...AUDIO_TYPES_BY_EXTENSION,
	...VIDEO_TYPES_BY_EXTENSION,
};

/** Filename hint for octet-stream uploads. Verify the bytes before serving inline. */
export function workspaceMediaTypeFromFilename(filename: string) {
	const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
	return extension && Object.hasOwn(MEDIA_TYPES_BY_EXTENSION, extension)
		? MEDIA_TYPES_BY_EXTENSION[extension]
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
	const type =
		mimeType === "application/octet-stream"
			? workspaceMediaTypeFromFilename(filename)
			: mimeType;
	if (typeof type !== "string") return;
	if (type.startsWith("image/")) return "image";
	if (type.startsWith("video/")) return "video";
	if (type.startsWith("audio/")) return "audio";
	if (type === "application/pdf") return "pdf";
}

export const WorkspaceUploadKindSchema = z.enum([
	...WorkspaceFileMediaKindSchema.options,
	"text",
	"markdown",
	"json",
	"csv",
	"tsv",
	"xlsx",
	"docx",
	"pptx",
	"file",
]);
export type WorkspaceUploadKind = z.infer<typeof WorkspaceUploadKindSchema>;

export function isWorkspaceFileMediaKind(
	kind: unknown,
): kind is WorkspaceFileMediaKind {
	return WorkspaceFileMediaKindSchema.safeParse(kind).success;
}

export function workspaceUploadKind(
	mimeType: unknown,
	filename: string,
): WorkspaceUploadKind {
	const mime = typeof mimeType === "string" ? mimeType.toLowerCase() : "";
	const format = workspaceFileTextFormat(filename, mime);
	if (format === "csv")
		return /\.tsv$/i.test(filename) || mime === "text/tab-separated-values"
			? "tsv"
			: "csv";
	if (format === "text") {
		if (/\.(md|markdown|mdx)$/i.test(filename) || /\bmarkdown\b/.test(mime))
			return "markdown";
		if (/\.(json|jsonl|ndjson|json5)$/i.test(filename) || /\bjson\b/.test(mime))
			return "json";
		return isTextFile(filename, mime) ? "text" : "file";
	}
	return format ?? workspaceFileMediaKind(mime, filename) ?? "file";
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
