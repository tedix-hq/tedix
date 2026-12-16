import * as z from "zod";

const WORK_ITEM_ID_RULE =
	"must be a full UUID or a UUID prefix of at least 8 hex characters";

export const WorkItemIdOrPrefixSchema = z
	.union(
		[
			z.uuid(),
			z.string().regex(/^[a-f\d]{8}(?:[a-f\d-]{0,27})$/i, WORK_ITEM_ID_RULE),
		],
		{ error: WORK_ITEM_ID_RULE },
	)
	.describe(
		"Canonical Work UUID or an unambiguous UUID prefix of at least eight hex characters. Never pad or invent a UUID; ambiguous prefixes return candidates.",
	);
