import { describe, expect, it } from "vite-plus/test";
import { tediEmailContract } from "./tedi-email";

const tediId = "00000000-0000-4000-8000-000000000001";
const resourceId = "00000000-0000-4000-8000-000000000002";

describe("tedi email GET query strings", () => {
	it.each([
		{ route: "listInbox", input: { tediId }, field: "unread" },
		{
			route: "readThread",
			input: { tediId, threadId: resourceId },
			field: "markRead",
		},
	] as const)(
		"$route parses $field as a boolean",
		({ route, input, field }) => {
			const schema = tediEmailContract[route]["~orpc"].inputSchemas[0]!;
			expect(schema.parse({ ...input, [field]: "true" })).toEqual({
				...input,
				[field]: true,
			});
			expect(schema.parse({ ...input, [field]: "false" })).toEqual({
				...input,
				[field]: false,
			});
			expect(schema.safeParse({ ...input, [field]: "no" }).success).toBe(false);
		},
	);

	it.each([
		{ route: "listInbox", input: { tediId }, field: "limit", max: 100 },
		{
			route: "search",
			input: { tediId, query: "invoice" },
			field: "limit",
			max: 100,
		},
		{
			route: "getAttachment",
			input: { tediId, attachmentId: resourceId },
			field: "maxBytes",
			max: 2_000_000,
		},
		{
			route: "getMessageSource",
			input: { tediId, messageId: resourceId, part: "raw" },
			field: "maxBytes",
			max: 500_000,
		},
		{ route: "listAddressRequests", input: {}, field: "limit", max: 100 },
	] as const)(
		"$route parses $field as an integer within bounds",
		({ route, input, field, max }) => {
			const schema = tediEmailContract[route]["~orpc"].inputSchemas[0]!;
			expect(schema.parse({ ...input, [field]: "20" })).toEqual({
				...input,
				[field]: 20,
			});
			expect(schema.parse({ ...input, [field]: String(max) })).toEqual({
				...input,
				[field]: max,
			});
			for (const value of ["1.5", "0", String(max + 1)]) {
				expect(schema.safeParse({ ...input, [field]: value }).success).toBe(
					false,
				);
			}
		},
	);
});
