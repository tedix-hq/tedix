import { expect, it } from "vite-plus/test";
import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";

it.each([
	{ markdown: "# Hi" },
	{ richText: { type: "doc", children: [{ type: "paragraph" }] } },
])("rejects document content that would be silently discarded: %j", (body) => {
	const result = OsOutputContentInputSchema.safeParse({
		kind: "document",
		blocks: [],
		...body,
	});
	expect(result.success).toBe(false);
});
