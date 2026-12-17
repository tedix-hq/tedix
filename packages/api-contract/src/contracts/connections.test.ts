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

describe("initiateConnection input limits", () => {
	const schema =
		connectionsContract.initiateConnection["~orpc"].inputSchemas[0]!;

	it("accepts a 200-character appId and rejects a 201-character appId", () => {
		expect(schema.safeParse({ appId: "a".repeat(200) }).success).toBe(true);
		expect(schema.safeParse({ appId: "a".repeat(201) }).success).toBe(false);
	});

	it("accepts a 4096-character scopes string and rejects a longer one", () => {
		const accepts = (scopes: string) =>
			schema.safeParse({ appId: "acme", scopes }).success;

		expect(accepts("s".repeat(4096))).toBe(true);
		expect(accepts("s".repeat(4097))).toBe(false);
	});

	it("limits the scopes array to 100 entries of 1 to 512 characters", () => {
		const accepts = (scopes: string[]) =>
			schema.safeParse({ appId: "acme", scopes }).success;
		const scopes = Array.from({ length: 100 }, () => "s".repeat(512));

		expect(accepts(scopes)).toBe(true);
		expect(accepts([...scopes, "s"])).toBe(false);
		expect(accepts([""])).toBe(false);
		expect(accepts(["s".repeat(513)])).toBe(false);
	});
});
