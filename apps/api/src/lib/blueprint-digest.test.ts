import { describe, expect, it } from "vite-plus/test";
import { canonicalDigest, canonicalJson } from "./blueprint-digest";

describe("blueprint content digests", () => {
	it.each(['{"marker":1}', "null", "0", "false", '"data"', "[2,1]"])(
		"preserves JSON-owned __proto__ with value %s at every depth",
		async (value) => {
			const json = `{"__proto__":${value}}`;
			for (const [input, empty] of [
				[json, "{}"],
				[`{"nested":${json}}`, '{"nested":{}}'],
				[`[${json}]`, "[{}]"],
			]) {
				const parsed = JSON.parse(input);
				expect(canonicalJson(parsed)).toBe(input);
				expect(canonicalJson(parsed)).not.toBe(
					canonicalJson(JSON.parse(empty)),
				);
				expect(await canonicalDigest(parsed)).not.toBe(
					await canonicalDigest(JSON.parse(empty)),
				);
			}
		},
	);

	it("preserves canonical bytes and SHA-256 for ordinary blueprint exports", async () => {
		const definition = {
			requirements: null,
			gadgets: [
				{
					name: "Example",
					manifest: { entry: "main.ts", capabilities: [] },
				},
			],
		};
		expect(canonicalJson(definition)).toBe(
			'{"gadgets":[{"manifest":{"capabilities":[],"entry":"main.ts"},"name":"Example"}],"requirements":null}',
		);
		expect(await canonicalDigest(definition)).toBe(
			"0d5380f1d7106c87425bf0e9f832f56ab1b3bb7c6386e5ee0525addfc680b65e",
		);
	});
});
