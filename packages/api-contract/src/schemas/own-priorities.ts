import * as z from "zod";
import { CURRENT_PRIORITIES_MAX_CHARS } from "./user-settings";

/** The caller's own priorities, as they see and edit them. */
export const OwnPrioritiesSchema = z.object({
	text: z.string().describe("One per line; empty when none are saved"),
	confirmedAt: z.iso.datetime().nullable(),
	revision: z.number().int(),
});
export const SaveOwnPrioritiesInputSchema = z.object({
	text: z
		.string()
		.trim()
		.max(CURRENT_PRIORITIES_MAX_CHARS)
		.describe("The whole list; empty removes it"),
	expectedRevision: z.number().int().min(0),
});
