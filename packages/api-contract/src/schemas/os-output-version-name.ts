import * as z from "zod";

export const OUTPUT_VERSION_NAME_MAX_LENGTH = 120;
const versionName = z
	.string()
	.trim()
	.min(1)
	.max(OUTPUT_VERSION_NAME_MAX_LENGTH);

export const nameOutputRevisionInput = z.strictObject({
	outputId: z.uuid().describe("ID of the Sheet"),
	revision: z.coerce
		.number<number>()
		.int()
		.positive()
		.describe("Version number from version history"),
	name: versionName.describe("Name to give this version"),
});

export const nameOutputRevisionResult = z.object({
	revision: z.number().int().positive(),
	name: versionName,
});
