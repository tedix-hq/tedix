import * as z from "zod";

export const WORKSPACE_FILE_MAX_BYTES = 200 * 1024 * 1024;
export const WORKSPACE_PHOTO_MAX_BYTES = 20 * 1024 * 1024;
export const WORKSPACE_PHOTO_UPLOAD_CAPABILITY = "workspaceFiles.uploadPhoto";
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

export const WORKSPACE_CHAT_FILE_LIMIT = 100;

export const WorkspaceChatAttachmentsSchema = z
	.array(
		z.union([
			z.object({ outputId: z.uuid(), chatOnly: z.literal(true) }),
			z.object({
				outputId: z.string().min(1).max(200),
				chatOnly: z.never().optional(),
			}),
		]),
	)
	.max(WORKSPACE_CHAT_FILE_LIMIT);

export interface WorkspaceChatAttachmentInput {
	outputId: string;
	chatOnly?: true;
}

export const OwnPlanMissSchema = z.enum(["all", "rest", "scan"]);
export type OwnPlanMiss = z.infer<typeof OwnPlanMissSchema>;

export interface WorkspaceChatAttachment extends WorkspaceChatAttachmentInput {
	title: string;
	revision: number;
	revisionId: string;
	/**
	 * What Claude Code or Codex on the person's own computer misses of this
	 * file: all of it, all but the start, or, for Codex only, a scanned PDF.
	 */
	ownPlanMisses?: OwnPlanMiss;
}

export const WorkspaceFileMetadataSchema = z.object({
	filename: z
		.string()
		.overwrite(
			(name) =>
				name
					// A Mac can store "ü" as two characters, which no typed "ü" finds.
					.normalize("NFC")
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
export const WorkspacePhotoMetadataSchema = WorkspaceFileMetadataSchema.extend({
	mimeType: z
		.string()
		.refine((type) => WORKSPACE_FILE_IMAGE_TYPES.includes(type)),
	size: z.number().int().min(1).max(WORKSPACE_PHOTO_MAX_BYTES),
});

/** Where a file downloaded in a browser tab came from. */
export const WorkspaceFileSourceSchema = z.object({
	url: z
		.url({ protocol: /^https?$/ })
		.max(8192)
		.overwrite((value) => {
			const url = URL.parse(value);
			return url ? `${url.origin}${url.pathname}` : value;
		})
		.describe(
			"Address the file was downloaded from. Its query is dropped, because it can hold a key",
		),
	tedi: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.optional()
		.describe("Name of the tedi that downloaded it; absent for a person"),
});
export type WorkspaceFileSource = z.infer<typeof WorkspaceFileSourceSchema>;
export const WorkspaceFilePartSchema = z.object({
	partNumber: z.number().int().min(1).max(25),
	etag: z
		.string()
		.overwrite((etag) => etag.replace(/^"(.*)"$/, "$1"))
		.min(1)
		.max(200)
		.describe("Copy etag from the successful PUT JSON body or ETag header"),
});

export const WorkspaceFileManifestSchema = WorkspaceFileMetadataSchema.extend({
	organizationId: z.string().min(1),
	/** The workspace that holds the file; for a task file, its Work Item. */
	workspaceId: z.uuid(),
	resourceId: z.uuid(),
	/** Held by a task, so access to the task decides who can open it. */
	taskFile: z.literal(true).optional(),
	/** Only this published app and uploader can confirm the photo. */
	appPhoto: z.object({ gadgetId: z.uuid(), revisionId: z.uuid() }).optional(),
	uploadId: z.string().min(1).optional(),
	uploadedEtag: z.string().min(1).optional(),
	createdByKind: z.enum(["user", "tedi", "external_agent", "service"]),
	createdById: z.string().min(1),
	createdAt: z.iso.datetime(),
	expiresAt: z.iso.datetime(),
	mimeValidated: z.boolean().optional(),
	chatOnly: z.boolean().optional(),
	chatReady: z.boolean().optional(),
	versionOfOutputId: z.uuid().optional(),
	/** Read once, when a chat upload is confirmed. */
	ownPlanMisses: OwnPlanMissSchema.optional(),
	source: WorkspaceFileSourceSchema.optional(),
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
/** What a link to a file on a task is signed for. */
export const TASK_FILE_READ_ACTION = "read:task";
export function workspaceFileReadAction(chat?: WorkspaceChatFileLocation) {
	return chat ? `read:chat:${chat.conversationId}:${chat.seq}` : "read";
}
