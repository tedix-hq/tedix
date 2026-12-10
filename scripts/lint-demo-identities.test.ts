import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { demoIdentityFindings } from "./lint-demo-identities";

const denylist = [
	{ words: 1, sha256: createHash("sha256").update("realperson").digest("hex") },
	{
		words: 2,
		sha256: createHash("sha256").update("private customer").digest("hex"),
	},
];

describe("demo identity guard", () => {
	test("matches names, possessives, emails, punctuation and Unicode escapes without leaking text", () => {
		for (const text of [
			"REALPERSON’s review",
			"realperson@fictional.example",
			"Private-Customer",
			"private_customer",
			"Private\nCustomer",
			String.raw`"\u0052ealperson"`,
		]) {
			const findings = demoIdentityFindings(
				"fixtures/example.json",
				text,
				denylist,
			);
			expect(findings).toHaveLength(1);
			expect(findings[0]).toBe(
				"fixtures/example.json:1: use a fictional sample identity",
			);
		}
	});
});
