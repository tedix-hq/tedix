import * as z from "zod";

export const ScreenContextSchema = z.strictObject({
	task: z.string().trim().min(1).max(3000),
	frame: z
		.string()
		.max(5000000)
		.regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/),
	width: z.int().min(1).max(1920),
	height: z.int().min(1).max(1920),
	history: z.array(z.string().max(5000)).max(24),
	teach: z.boolean(),
});
export const ScreenReplySchema = z.object({
	step: z.string().min(1).max(8192),
});
