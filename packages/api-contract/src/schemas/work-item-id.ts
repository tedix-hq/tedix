import * as z from "zod";

export const WorkItemIdOrPrefixSchema = z
	.union([z.uuid(), z.string().regex(/^[a-f\d]{8}(?:[a-f\d-]{0,27})$/i)])
	.describe(
		"Canonical Work UUID or an unambiguous UUID prefix of at least eight hex characters. Never pad or invent a UUID; ambiguous prefixes return candidates.",
	);
