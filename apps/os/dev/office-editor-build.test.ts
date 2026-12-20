import { createHash } from "node:crypto";
import { brotliCompressSync, constants } from "node:zlib";
import { expect, it } from "vite-plus/test";
import { OFFICE_EDITOR_VERSIONS } from "../../../packages/api-contract/src/assets/office-editor-versions";
import clientShas from "../../../packages/api-contract/src/assets/office-editor-client-shas.json";
import {
	assertOfficeEditorVersion,
	officeEditorClientMatches,
} from "./office-editor-build";

it("requires a new recorded version for a changed client", () => {
	const version = OFFICE_EDITOR_VERSIONS.document;
	const versions: Record<string, string> = clientShas.document;
	expect(() =>
		assertOfficeEditorVersion("document", versions[version]!),
	).not.toThrow();
	expect(() => assertOfficeEditorVersion("document", "a".repeat(64))).toThrow(
		"bump its OFFICE_EDITOR_VERSIONS version",
	);
});

it("accepts different Brotli streams for the exact same editor source", () => {
	const source = 'document.title = "Résumé";\n'.repeat(100);
	const sha256 = createHash("sha256").update(source).digest("hex");
	const compress = (quality: number) =>
		brotliCompressSync(source, {
			params: { [constants.BROTLI_PARAM_QUALITY]: quality },
		}).toString("base64");
	const fastStream = compress(0);
	const smallStream = compress(constants.BROTLI_MAX_QUALITY);

	expect(fastStream).not.toBe(smallStream);
	for (const sourceBrotliBase64 of [fastStream, smallStream]) {
		const generated = JSON.stringify({ sha256, sourceBrotliBase64 });
		expect(officeEditorClientMatches(generated, source, sha256)).toBe(true);
	}
});

it("rejects stale metadata, changed source bytes, and corrupt Brotli", () => {
	const source = 'document.title = "Résumé";\n';
	const sha256 = createHash("sha256").update(source).digest("hex");
	const artifact = {
		sha256,
		sourceBrotliBase64: brotliCompressSync(source).toString("base64"),
	};

	expect(
		officeEditorClientMatches(
			JSON.stringify({ ...artifact, sha256: "0".repeat(64) }),
			source,
			sha256,
		),
	).toBe(false);
	expect(
		officeEditorClientMatches(JSON.stringify(artifact), source + "\n", sha256),
	).toBe(false);
	expect(
		officeEditorClientMatches(
			JSON.stringify({ ...artifact, sourceBrotliBase64: "/w==" }),
			source,
			sha256,
		),
	).toBe(false);
});
