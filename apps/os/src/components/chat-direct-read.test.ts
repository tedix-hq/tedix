import type { HomeReadOnlyApp } from "@tedix/api-contract/schemas/kernel-runtime";
import { expect, test, vi } from "vite-plus/test";
import { buildReadArguments } from "./chat-direct-read";

vi.mock("@/lib/api", () => ({ osDirectReadApi: {} }));

const tool: HomeReadOnlyApp["tools"][number] = {
	name: "list",
	title: "List items",
	description: null,
	connectionState: "connected",
	connectionReason: null,
	connectProviderId: null,
	inputSchema: {
		type: "object",
		properties: {
			limit: { type: "integer" },
			includeArchived: { type: "boolean" },
			score: { type: "number" },
		},
	},
};

test("rejects a fractional integer argument", () => {
	expect(() => buildReadArguments(tool, { limit: "1.5" })).toThrow(
		"Enter a whole number",
	);
});

test.each(["yes", "1"])("rejects %s as a boolean argument", (value) => {
	expect(() => buildReadArguments(tool, { includeArchived: value })).toThrow(
		"Enter true or false",
	);
});

test.each([
	["True", true],
	["FALSE", false],
])("coerces valid read arguments with boolean %s", (value, expected) => {
	expect(
		buildReadArguments(tool, {
			limit: "2",
			includeArchived: value,
			score: "1.5",
		}),
	).toEqual({ limit: 2, includeArchived: expected, score: 1.5 });
});
