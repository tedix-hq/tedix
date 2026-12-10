import { describe, expect, it } from "vite-plus/test";
import { findSecretValuePattern } from "./secret-egress-scan";

// Fakes are assembled at runtime so the repository secret scan stays quiet.
const GITHUB_TOKEN = ["ghp", "0123456789abcdefghij0123"].join("_");
const STRIPE_KEY = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
const JWT = [
	"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
	"eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkZha2UifQ",
	"SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
].join(".");
const OPAQUE_KEY = "a8f3k29dj4h5l6m7n8b9v0c1x2z3q4w5e6r7t8y9";

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/** A ~32 KB PDF-shaped payload with high-entropy (compressed-looking) bytes. */
function syntheticPdf(size = 32 * 1024): Uint8Array {
	const header = new TextEncoder().encode("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
	const bytes = new Uint8Array(size);
	bytes.set(header);
	let seed = 0x2545f491;
	for (let i = header.length; i < size; i++) {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		bytes[i] = seed & 0xff;
	}
	return bytes;
}

const uploadSchema = {
	type: "object",
	properties: {
		file: {
			type: "object",
			properties: {
				base64: { type: "string", contentEncoding: "base64" },
				filename: { type: "string" },
				mimeType: { type: "string" },
			},
		},
	},
};

describe("findSecretValuePattern", () => {
	describe("file uploads", () => {
		const pdf = toBase64(syntheticPdf());

		it("still blocks secrets in a filename, beside the file, or in decoded text", () => {
			for (const secret of [JWT, STRIPE_KEY, GITHUB_TOKEN]) {
				expect(
					findSecretValuePattern(
						{
							file: {
								base64: pdf,
								filename: `${secret}.pdf`,
								mimeType: "application/pdf",
							},
						},
						uploadSchema,
					),
				).not.toBeNull();
			}
			const textFile = toBase64(
				new TextEncoder().encode(`STRIPE_KEY=${STRIPE_KEY}\n`),
			);
			expect(
				findSecretValuePattern(
					{ file: { base64: textFile, filename: "env.txt" } },
					uploadSchema,
				),
			).toBe("prefixed API key");
		});
	});

	it("blocks API keys and JWTs in ordinary string arguments and keys", () => {
		expect(findSecretValuePattern({ query: `use ${STRIPE_KEY}` })).toBe(
			"prefixed API key",
		);
		expect(findSecretValuePattern({ note: JWT })).toBe("JWT");
		expect(findSecretValuePattern({ header: `Bearer ${OPAQUE_KEY}` })).toBe(
			"Bearer token",
		);
	});
});
