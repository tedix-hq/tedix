import * as z from "zod";
import { actions, followUpActions } from "../utils/mac-control";

const jpeg = z
	.string()
	.max(5000000)
	.regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/);
export const ScreenContextSchema = z.strictObject({
	task: z.string().trim().min(1).max(3000),
	frame: jpeg,
	recent: z
		.array(
			z.strictObject({
				frame: jpeg.max(250000),
				ageMs: z.int().min(0).max(60000),
			}),
		)
		.max(7)
		.optional(),
	width: z.int().min(1).max(1920),
	height: z.int().min(1).max(1920),
	history: z.array(z.string().max(5000)).max(24),
	teach: z.boolean(),
	steps: z.boolean().optional(),
});
export const ScreenReplySchema = z.object({
	step: z.string().min(1).max(8192),
});

const record = {
	routineEdit: z.boolean(),
	text: z.string().max(8192),
};
/** One closed record of a plan that arrives in parts. */
export const ScreenRecordSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("step"),
		step: z.strictObject({
			...record,
			action: z.enum([...actions, "done", "blocked", "wait"]),
			x: z.int(),
			y: z.int(),
			x2: z.int(),
			y2: z.int(),
		}),
	}),
	z.strictObject({
		type: z.literal("then"),
		step: z.strictObject({
			...record,
			action: z.enum(followUpActions),
			x: z.int().optional(),
			y: z.int().optional(),
			x2: z.int().optional(),
			y2: z.int().optional(),
		}),
	}),
]);
