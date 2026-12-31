import * as z from "zod";
import { OsCreatedByKindSchema } from "./os-collaboration";

export const SearchMakerSchema = z.object({
	kind: OsCreatedByKindSchema.exclude(["service"]),
	id: z.string().min(1).max(256),
});

export const SearchCreationSchema = z.object({
	maker: SearchMakerSchema.optional(),
	createdFrom: z.iso.datetime().optional().describe("Inclusive creation time"),
	createdBefore: z.iso
		.datetime()
		.optional()
		.describe("Exclusive creation time"),
});

export type SearchCreation = z.infer<typeof SearchCreationSchema>;
