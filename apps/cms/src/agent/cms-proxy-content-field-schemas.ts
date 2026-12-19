import { contentBylineInputSchema } from "emdash/api/schemas";
import * as z from "zod";
import { blockSlug } from "./cms-proxy-shared-schemas";

export const contentReferencesSchema = z
	.record(blockSlug, z.array(z.string()).max(1000))
	.describe(
		"Reference field slugs mapped to entry IDs; publish the draft to make links live",
	);

export const contentBylinesSchema = z
	.array(z.fromJSONSchema(contentBylineInputSchema.toJSONSchema()))
	.optional()
	.describe(
		"Author bylines (replaces existing list); roleLabel is optional and null clears it",
	);
