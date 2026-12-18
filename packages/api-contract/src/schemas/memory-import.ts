import * as z from "zod";
import {
	TEDI_CORE_MEMORY_SECTION_KEYS,
	TEDI_MEMORY_NOTE_DESCRIPTION_LIMIT,
	TEDI_MEMORY_NOTE_LIMIT,
} from "./tedi-memory";

export const MemoryImportInputSchema = z.strictObject({
	target: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("workspace"), workspaceId: z.uuid() }),
		z.strictObject({ kind: z.literal("tedi"), slug: z.string().trim().min(1) }),
	]),
	bundle: z.string(),
});

export const MemoryImportOutputSchema = z.object({
	imported: z.number().int().nonnegative(),
});

export const TediCoreMemoryImportValueSchema = z.partialRecord(
	z.enum(TEDI_CORE_MEMORY_SECTION_KEYS),
	z.string(),
);

export const TediMemoryNoteImportValueSchema = z
	.strictObject({
		description: z.string().max(TEDI_MEMORY_NOTE_DESCRIPTION_LIMIT),
		content: z.string().max(TEDI_MEMORY_NOTE_LIMIT),
	})
	.nullable();
