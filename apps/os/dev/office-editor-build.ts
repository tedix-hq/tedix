import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import type { Plugin } from "vite-plus";
import { OFFICE_EDITOR_VERSIONS } from "../../../packages/api-contract/src/assets/office-editor-versions";
import clientShas from "../../../packages/api-contract/src/assets/office-editor-client-shas.json";

export function officeEditorClientMatches(
	generated: string,
	source: string,
	sha256: string,
): boolean {
	try {
		const client = JSON.parse(generated);
		return (
			client?.sha256 === sha256 &&
			typeof client.sourceBrotliBase64 === "string" &&
			brotliDecompressSync(
				Buffer.from(client.sourceBrotliBase64, "base64"),
			).equals(Buffer.from(source, "utf8"))
		);
	} catch {
		return false;
	}
}

export function assertOfficeEditorVersion(
	editor: keyof typeof OFFICE_EDITOR_VERSIONS,
	sha256: string,
	version: number = OFFICE_EDITOR_VERSIONS[editor],
	versions: Readonly<Record<string, string>> = clientShas[editor],
) {
	if (versions[version] !== sha256) {
		throw new Error(
			`${editor} client SHA-256 ${sha256} is not recorded for blueprint version ${version}. ` +
				"Run its build script without --check to bump its OFFICE_EDITOR_VERSIONS version and record " +
				"the SHA in packages/api-contract/src/assets/office-editor-client-shas.json.",
		);
	}
}

const versionConstants = {
	document: "DOC_BLUEPRINT_VERSION",
	sheet: "SHEET_BLUEPRINT_VERSION",
	presentation: "SLIDES_BLUEPRINT_VERSION",
} as const;

export async function recordOfficeEditorVersion(
	editor: keyof typeof OFFICE_EDITOR_VERSIONS,
	sha256: string,
) {
	const current = OFFICE_EDITOR_VERSIONS[editor];
	const versions: Record<string, string> = clientShas[editor];
	if (versions[current] === sha256) return;
	const next = current + 1;
	const versionsFile = new URL(
		"../../../packages/api-contract/src/assets/office-editor-versions.ts",
		import.meta.url,
	);
	const declaration = `export const ${versionConstants[editor]} = ${current};`;
	const source = await readFile(versionsFile, "utf8");
	if (!source.includes(declaration))
		throw new Error(`Cannot find ${declaration} in office-editor-versions.ts`);
	await writeFile(
		versionsFile,
		source.replace(
			declaration,
			`export const ${versionConstants[editor]} = ${next};`,
		),
	);
	await writeFile(
		new URL(
			"../../../packages/api-contract/src/assets/office-editor-client-shas.json",
			import.meta.url,
		),
		JSON.stringify(
			{ ...clientShas, [editor]: { ...versions, [next]: sha256 } },
			null,
			"\t",
		) + "\n",
	);
	console.log(`Recorded ${editor} client as blueprint version ${next}`);
}

export function officeEditorBuildPlugin(): Plugin {
	return {
		name: "tedix-office-editor-versions",
		apply: "build",
		buildStart() {
			for (const editor of ["doc", "sheet", "slides"]) {
				execFileSync(
					"bun",
					[
						fileURLToPath(
							new URL(`../scripts/build-${editor}-client.ts`, import.meta.url),
						),
						"--check",
					],
					{ stdio: "inherit" },
				);
			}
		},
	};
}

/**
 * An editor's entry file. The minifier hands out short names to variables by
 * use, and the scan of public files refuses one that is also a product's
 * name. A name the entry seems to take from the page is never handed out.
 */
export function officeEditorEntry(file: string, resolveDir: string) {
	const reserved = ["t", 3].join("");
	return {
		contents: `import ${JSON.stringify(`./${file}`)}; typeof ${reserved};`,
		resolveDir,
		loader: "ts" as const,
	};
}
