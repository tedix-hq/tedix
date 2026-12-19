import { describe, expect, it } from "vite-plus/test";
import {
	decryptAppSecret,
	decryptCatalogAppSecret,
	decryptSecret,
	decryptTediSecret,
	encryptSecret,
	encryptTediSecret,
} from "./secrets-encryption";
import {
	generateMasterKey,
	masterKeyFingerprints,
	splitMasterKeys,
} from "./secrets-key-derivation";

const ORG = "11111111-1111-4111-8111-111111111111";
const TEDI = "22222222-2222-4222-8222-222222222222";

// These envelopes were written before the split. Round trips alone would not
// catch a change to the storage format or to a scope's HKDF parameters.
it.each([
	[
		"org",
		decryptSecret,
		"av3AtdQoTWOL1aY5EmjHgzNTe0EH0R8ZCozS5l7fShpmy+BddQAeNL4QLgH9iQ==",
	],
	[
		"app",
		decryptAppSecret,
		"C4ROBEPm+RA+4CGASY+YvdB6bNsnbX8SPgB4HBjyKvlytUqonjTo+jddQxdvfA==",
	],
	[
		"tedi",
		decryptTediSecret,
		"nX/5Wf4eqem6AzMf+gHe0dT779GG53rSsu2/3Rq1dThos8j+9u8Uq1WH39HFvQ==",
	],
	[
		"catalog app",
		decryptCatalogAppSecret,
		"QG875RjXiC3Xj9DLXLt3ScNcm9MZcf2C4k+ECNRclCVTtbL5zBS6lTZIv2jhVw==",
	],
])("reads a stored %s envelope", async (_scope, decrypt, encrypted) => {
	const key = btoa("test key for encryption fixtures");
	expect(await decrypt(key, "fixture-id", encrypted)).toBe("Stored secret 🔑");
});

describe("master key list", () => {
	it("rejects an empty value rather than deriving from nothing", () => {
		expect(() => splitMasterKeys("  ,  ")).toThrow(/empty/i);
	});
});

describe("master key fingerprints", () => {
	it("is stable for the same value and keeps window order", async () => {
		const next = generateMasterKey();
		const previous = generateMasterKey();
		const window = `${next},${previous}`;

		const first = await masterKeyFingerprints(window);
		expect(first).toEqual(await masterKeyFingerprints(window));
		expect(first).toHaveLength(2);
		for (const fingerprint of first)
			expect(fingerprint).toMatch(/^[0-9a-f]{12}$/);
		expect(first[0]).toBe((await masterKeyFingerprints(next))[0]);
		expect(first[1]).toBe((await masterKeyFingerprints(previous))[0]);
		expect(first[0]).not.toBe(first[1]);
	});

	it("rejects a malformed key with the decrypt path's error", async () => {
		await expect(masterKeyFingerprints("not-base64!")).rejects.toThrow(
			/not valid base64/,
		);
		await expect(masterKeyFingerprints(btoa("short"))).rejects.toThrow(
			/must be 32 bytes/,
		);
	});
});

describe("rotation window", () => {
	it("still reads a secret written under the old key", async () => {
		const previous = generateMasterKey();
		const next = generateMasterKey();
		const stored = await encryptSecret(previous, ORG, "hunter2");

		expect(await decryptSecret(`${next},${previous}`, ORG, stored)).toBe(
			"hunter2",
		);
		// And once the old key is dropped, that row must fail loudly.
		await expect(decryptSecret(next, ORG, stored)).rejects.toThrow(
			/Unable to decrypt/,
		);
	});

	it("writes with the primary key, so a migrated row survives the drop", async () => {
		const previous = generateMasterKey();
		const next = generateMasterKey();

		const stored = await encryptTediSecret(
			`${next},${previous}`,
			TEDI,
			"token-value",
		);

		// Written under `next`, so dropping `previous` changes nothing.
		expect(await decryptTediSecret(next, TEDI, stored)).toBe("token-value");
		// And it is genuinely the new key, not the old one still doing the work.
		await expect(decryptTediSecret(previous, TEDI, stored)).rejects.toThrow(
			/Unable to decrypt/,
		);
	});

	it("does not let a wrong key return plausible bytes", async () => {
		const real = generateMasterKey();
		const wrong = generateMasterKey();
		const stored = await encryptSecret(real, ORG, "hunter2");

		// AES-GCM authenticates, so a wrong key throws instead of returning junk.
		await expect(decryptSecret(wrong, ORG, stored)).rejects.toThrow(
			/Unable to decrypt/,
		);
	});

	it("keeps per-scope separation: an org key cannot read a tedi secret", async () => {
		const key = generateMasterKey();
		const stored = await encryptTediSecret(key, TEDI, "token-value");
		await expect(decryptSecret(key, TEDI, stored)).rejects.toThrow(
			/Unable to decrypt/,
		);
	});

	it("rejects a malformed key in the list instead of silently skipping it", async () => {
		const good = generateMasterKey();
		const stored = await encryptSecret(good, ORG, "hunter2");
		await expect(
			decryptSecret(`${good},not-a-32-byte-key`, ORG, stored),
		).rejects.toThrow(/base64|32 bytes/);
	});
});
