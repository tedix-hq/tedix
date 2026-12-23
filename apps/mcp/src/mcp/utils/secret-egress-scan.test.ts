import { describe, expect, it } from "vite-plus/test";
import { findSecretValuePattern } from "./secret-egress-scan";

// Fakes are assembled at runtime so the repository secret scan stays quiet.
const STRIPE_KEY = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
const JWT = [
	"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
	"eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkZha2UifQ",
	"SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
].join(".");
const OPAQUE_KEY = "a8f3k29dj4h5l6m7n8b9v0c1x2z3q4w5e6r7t8y9";

describe("findSecretValuePattern", () => {
	it("detects a JWT in the filename of an otherwise clean upload", () => {
		const file = { base64: btoa("%PDF-1.7\n"), filename: "report.pdf" };
		expect(findSecretValuePattern({ file })).toBeNull();
		expect(
			findSecretValuePattern({ file: { ...file, filename: `${JWT}.pdf` } }),
		).toBeTruthy();
	});

	it("detects an API key in decoded upload text", () => {
		const file = {
			base64: btoa(`STRIPE_KEY=${STRIPE_KEY}\n`),
			filename: "env.txt",
		};
		expect(findSecretValuePattern({ file })).toBeTruthy();
	});

	it("detects a bearer token in an ordinary argument", () => {
		expect(
			findSecretValuePattern({ header: `Bearer ${OPAQUE_KEY}` }),
		).toBeTruthy();
	});
});
