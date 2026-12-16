import { describe, expect, it } from "vite-plus/test";
import { connectionsContract } from "./connections";

const cases = [
	{
		name: "storeApiKey",
		procedure: connectionsContract.storeApiKey,
		base: { providerId: "acme" },
	},
	{
		name: "storeTediApiKey",
		procedure: connectionsContract.storeTediApiKey,
		base: {
			providerId: "acme",
			tediId: "019d0000-0000-7000-8000-000000000001",
		},
	},
];

const fields = (count: number) =>
	Object.fromEntries(
		Array.from({ length: count }, (_, i) => [`field${i}`, "v"]),
	);

describe.each(cases)("$name credential size limits", ({ procedure, base }) => {
	const schema = procedure["~orpc"].inputSchemas[0]!;
	const accepts = (input: Record<string, unknown>) =>
		schema.safeParse({ ...base, ...input }).success;

	it("accepts a typical key", () => {
		expect(accepts({ apiKey: "sk-test_51HfakeKey0123456789" })).toBe(true);
	});

	it("rejects an 8193-character apiKey", () => {
		expect(accepts({ apiKey: "a".repeat(8192) })).toBe(true);
		expect(accepts({ apiKey: "a".repeat(8193) })).toBe(false);
	});

	it("rejects more than 20 credential fields", () => {
		expect(accepts({ credentialFields: fields(20) })).toBe(true);
		expect(accepts({ credentialFields: fields(21) })).toBe(false);
	});

	it("rejects an over-long field value or name", () => {
		expect(accepts({ credentialFields: { token: "a".repeat(8193) } })).toBe(
			false,
		);
		expect(accepts({ credentialFields: { ["k".repeat(101)]: "v" } })).toBe(
			false,
		);
	});
});

describe("stageConnectTicket appId limit", () => {
	const schema =
		connectionsContract.stageConnectTicket["~orpc"].inputSchemas[0]!;

	it("rejects a 201-character appId", () => {
		expect(schema.safeParse({ appId: "a".repeat(200) }).success).toBe(true);
		expect(schema.safeParse({ appId: "a".repeat(201) }).success).toBe(false);
	});
});
