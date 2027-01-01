import {
	ScreenContextSchema,
	ScreenRecordSchema,
	ScreenReplySchema,
} from "../schemas/mac-control";
import "@orpc/openapi/extensions/route";
/**
 * Voice Contract
 *
 * Runtime-neutral speech utilities for Tedix OS, Home, and tedis. These endpoints
 * own product-level voice behavior above the concrete runtime body.
 */

import { eventIterator, oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";

export const SpokenReplySubjectSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("kernel"),
	}),
	z.object({
		type: z.literal("tedi"),
		tediId: z.uuid(),
	}),
]);

export const SynthesizeSpokenReplyInputSchema = z.object({
	subject: SpokenReplySubjectSchema,
	text: z.string().trim().min(1).max(8192),
	voice: z.string().trim().min(1).max(128).optional(),
});

export const SynthesizeSpokenReplyOutputSchema = z.object({
	audioBase64: z.string().min(1),
	mimeType: z.string().min(1),
	provider: z.enum(["azure", "workers-ai"]),
});

export const voiceContract = oc
	.route({ tags: ["voice"], prefix: "/voice" })
	.errors(baseErrors)
	.router({
		planMacStep: oc
			.route({
				method: "POST",
				path: "/mac-step",
				// Only the Desktop session can supply the locally approved screen.
				mcp: { hidden: true },
				summary: "Suggest one action for a shared Mac screenshot",
			})
			.input(ScreenContextSchema)
			.output(ScreenReplySchema),
		streamMacStep: oc
			.route({
				method: "POST",
				path: "/mac-step-stream",
				// Only the Desktop session can supply the locally approved screen.
				mcp: { hidden: true },
				summary: "Suggest an action and its follow-ups as each is complete",
				description:
					"The same suggestion as planMacStep, sent as closed records: the first action, then each follow-up. The follow-ups count only when the stream closes normally.",
			})
			.input(ScreenContextSchema)
			.output(eventIterator(ScreenRecordSchema)),
		prepareMacStep: oc
			.route({
				method: "POST",
				path: "/mac-step-ready",
				mcp: { hidden: true },
				summary: "Check that this session may ask for Mac actions",
				description:
					"Desktop asks this before the first suggestion of a task, so that the sign-in and access checks of that request are already answered. It reads no screen, asks no model and holds no credits.",
			})
			.input(z.strictObject({}))
			.output(z.object({ ready: z.literal(true) })),
		synthesizeSpokenReply: oc
			.route({
				method: "POST",
				path: "/spoken-reply",
				summary: "Synthesize one assistant spoken reply",
				description:
					"Runtime-neutral assistant TTS for Tedix OS's Speak affordance. Returns one audio rendition for a tedi or Home/kernel assistant turn; Tedix OS caches it per turn and replays it.",
			})
			.input(SynthesizeSpokenReplyInputSchema)
			.output(SynthesizeSpokenReplyOutputSchema),
	});
