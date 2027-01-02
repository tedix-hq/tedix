import * as z from "zod";
import {
	actions,
	followUpActions,
	MAX_ACTION_LATENESS_MS,
	MAX_SCREEN_DIMENSION,
	MAX_SEQUENCE_OFFSET_MS,
	screenDrawingSchema,
} from "../utils/mac-control";

export const StepTimingSchema = z
	.strictObject({
		offsetMs: z.int().min(0).max(MAX_SEQUENCE_OFFSET_MS),
		expiryMs: z
			.int()
			.min(1)
			.max(MAX_SEQUENCE_OFFSET_MS + MAX_ACTION_LATENESS_MS),
	})
	.refine(
		({ offsetMs, expiryMs }) =>
			expiryMs > offsetMs && expiryMs - offsetMs <= MAX_ACTION_LATENESS_MS,
	);

const jpeg = z
	.string()
	.max(5000000)
	.regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/);
const at = z.int().min(0);
const evidence = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("frame"), at, frame: jpeg.max(250000) }),
	z.strictObject({
		kind: z.enum(["plan", "result"]),
		at,
		text: z.string().max(1500),
	}),
]);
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
	width: z.int().min(1).max(MAX_SCREEN_DIMENSION),
	height: z.int().min(1).max(MAX_SCREEN_DIMENSION),
	history: z.array(z.string().max(5000)).max(24).optional(),
	timeline: z
		.strictObject({
			at,
			compacted: z.int().min(0),
			entries: z.array(evidence).max(18),
			recalled: z.array(evidence).max(3).optional(),
			recallRange: z.strictObject({ from: at, to: at }).optional(),
			checking: z.boolean().optional(),
		})
		.optional(),
	teach: z.boolean(),
	steps: z.boolean().optional(),
	timedSteps: z.boolean().optional(),
	verifiedCompletion: z.boolean().optional(),
	notes: z.boolean().optional(),
	checksCopies: z.boolean().optional(),
	drawings: z.boolean().optional(),
	declaresShow: z.boolean().optional(),
});
export const ScreenReplySchema = z.object({
	step: z.string().min(1).max(8192),
});

const record = {
	routineEdit: z.boolean(),
	text: z.string().max(8192),
	exactText: z.boolean().optional(),
	copied: z.boolean().optional(),
	timing: StepTimingSchema.nullish(),
	completes: z.boolean().optional(),
};
export const ScreenActionRecordSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("step"),
		step: z.strictObject({
			...record,
			showOnly: z.boolean().optional(),
			action: z.enum([...actions, "done", "blocked", "wait", "recall"]),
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
			// open_app only follows a note, as the action planned after it.
			action: z.enum([...followUpActions, "open_app"]),
			x: z.int().optional(),
			y: z.int().optional(),
			x2: z.int().optional(),
			y2: z.int().optional(),
		}),
	}),
]);

/** One closed record of a plan that arrives in parts. */
export const ScreenRecordSchema = z.discriminatedUnion("type", [
	...ScreenActionRecordSchema.options,
	z.strictObject({
		type: z.literal("drawing"),
		drawing: screenDrawingSchema(),
	}),
]);
