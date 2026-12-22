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

it.each(["stageConnectTicket", "initiateConnection"] as const)(
	"%s accepts app IDs up to 200 characters",
	(name) => {
		const schema = connectionsContract[name]["~orpc"].inputSchemas[0]!;
		expect(schema.safeParse({ appId: "a".repeat(200) }).success).toBe(true);
		expect(schema.safeParse({ appId: "a".repeat(201) }).success).toBe(false);
	},
);

describe("initiateConnection scope limits", () => {
	const schema =
		connectionsContract.initiateConnection["~orpc"].inputSchemas[0]!;
	const accepts = (scopes: string | string[]) =>
		schema.safeParse({ appId: "acme", scopes }).success;

	it("accepts a 4096-character scopes string and rejects a longer one", () => {
		expect(accepts("s".repeat(4096))).toBe(true);
		expect(accepts("s".repeat(4097))).toBe(false);
	});

	it("limits the scopes array to 100 entries of 1 to 512 characters", () => {
		const scopes = Array.from({ length: 100 }, () => "s".repeat(512));

		expect(accepts(scopes)).toBe(true);
		expect(accepts([...scopes, "s"])).toBe(false);
		expect(accepts([""])).toBe(false);
		expect(accepts(["s".repeat(513)])).toBe(false);
	});
});
