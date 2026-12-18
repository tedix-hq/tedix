import { z } from "zod";

/** Picture types the workspace chat can save, show and generate. */
export const WORKSPACE_IMAGE_MIME_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
] as const;

/** Largest picture the chat saves: 5 MiB of bytes. */
export const WORKSPACE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const WorkspaceImageSenderSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.uuid(),
	conversationId: z.uuid(),
	turnId: z.string().min(1),
	userId: z.string().min(1),
	title: z.string().trim().min(1).max(200),
});

/** Picture bytes saved as a workspace file, as the person who sent the turn. */
export const WorkspaceSaveImageSchema = WorkspaceImageSenderSchema.extend({
	mimeType: z.enum(WORKSPACE_IMAGE_MIME_TYPES),
	dataBase64: z
		.string()
		.max(Math.ceil(WORKSPACE_IMAGE_MAX_BYTES / 3) * 4)
		.regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type WorkspaceSaveImage = z.infer<typeof WorkspaceSaveImageSchema>;

/** Picture shapes the image model can make. */
export const WORKSPACE_IMAGE_ASPECT_RATIOS = [
	"1:1",
	"2:3",
	"3:2",
	"3:4",
	"4:3",
	"4:5",
	"5:4",
	"9:16",
	"16:9",
	"21:9",
] as const;

const prompt = z.string().trim().min(1).max(4000);
const aspectRatio = z.enum(WORKSPACE_IMAGE_ASPECT_RATIOS);

/** A picture generated for the sender, then saved like saveImage. */
export const WorkspaceGenerateImageSchema = WorkspaceImageSenderSchema.extend({
	prompt,
	aspectRatio: aspectRatio.optional(),
});
export type WorkspaceGenerateImage = z.infer<
	typeof WorkspaceGenerateImageSchema
>;

/**
 * One picture asked of the skill runtime's Google media route, which decides
 * who pays (the organization's Google key, else Tedix's Vertex project) and
 * records the usage.
 */
export const WorkspaceImageGenerationSchema = z.strictObject({
	organizationId: z.string().min(1),
	runId: z.string().min(1),
	prompt,
	aspectRatio,
});
export type WorkspaceImageGeneration = z.infer<
	typeof WorkspaceImageGenerationSchema
>;

export interface WorkspaceGeneratedImage {
	mimeType: string;
	dataBase64: string;
	model: string;
}

export interface WorkspaceSavedImage {
	outputId: string;
	title: string;
	mimeType: string;
	size: number;
	/** The model that made it, for a generated picture. */
	model?: string;
}
