import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { demoIdentityFindings } from "./lint-demo-identities";

const denylist = [
	{ words: 1, sha256: createHash("sha256").update("realperson").digest("hex") },
	{
		words: 2,
		sha256: createHash("sha256").update("private customer").digest("hex"),
	},
];

test("reports where private identities appear without disclosing them", () => {
	const path = "fixtures/example.json";
	for (const [source, line] of [
		["REALPERSON’s review", 1],
		["realperson@fictional.example", 1],
		["private_customer", 1],
		["Contact:\nPrivate\nCustomer", 2],
		[String.raw`"\u0052ealperson"`, 1],
	] as const) {
		const findings = demoIdentityFindings(path, source, denylist);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toStartWith(`${path}:${line}:`);
		expect(findings[0]).not.toMatch(
			/(?:r|\\u0052)ealperson|private[\s_-]+customer/i,
		);
	}
});
