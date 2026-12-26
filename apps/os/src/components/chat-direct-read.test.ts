import type { HomeReadOnlyApp } from "@tedix/api-contract/schemas/kernel-runtime";
import { expect, test, vi } from "vite-plus/test";
import { buildReadArguments, directReadIntent } from "./chat-direct-read";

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

test("reserves /read even when the command cannot be executed", () => {
	expect(directReadIntent(" /read app.list {bad}", false)).toEqual(
		expect.any(String),
	);
	expect(directReadIntent("/read app.list", true)).toEqual(expect.any(String));
	expect(directReadIntent("Please explain /read", false)).toBeNull();
	expect(directReadIntent("/reader", false)).toBeNull();
});
