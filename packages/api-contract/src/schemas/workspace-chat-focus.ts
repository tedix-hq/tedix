import * as z from "zod";

const focusText = (limit: number) =>
	z
		.string()
		.max(limit)
		.transform((value) => value.trim())
		.pipe(z.string().min(1));

export const AppRuntimeFocusSchema = z.object({
	anchor: focusText(256),
	label: focusText(120),
	context: z.string().max(2_000).optional(),
});

export const WorkspaceChatFocusSchema = AppRuntimeFocusSchema.extend({
	/** Absent for a page of Tedix OS, which the anchor names. */
	appId: z.uuid().optional(),
});

export type WorkspaceChatFocus = z.infer<typeof WorkspaceChatFocusSchema>;
