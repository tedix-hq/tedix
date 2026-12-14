import { readFileSync, readdirSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";

// A domain is either fully generated or fully hand-written. If a component
// reads one namespace while realtime writes the other, it renders stale forever
// with no error, retry or refetch.

const SRC = resolve(process.cwd(), "src");

/** Every product source file, minus tests, generated output, and the factory module. */
function sourceFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const filePath = join(directory, entry.name);
		if (filePath === join(SRC, "lib", "query-options")) return [];
		if (entry.isDirectory()) return sourceFiles(filePath);
		if (![".ts", ".tsx"].includes(extname(filePath))) return [];
		if (filePath.includes(".test.")) return [];
		if (filePath.endsWith("routeTree.gen.ts")) return [];
		// The shared module defines generated keys; counting it as a
		// caller would make every domain look generated.
		if (filePath.endsWith(join("lib", "os-query-options.ts"))) return [];
		return [filePath];
	});
}

/**
 * Whole-line comments removed. Both namespaces are named in prose all over this
 * codebase — including the docblock of the module under test, which has to name
 * the generated factories it deliberately does not call — and prose is not a
 * cache read.
 */
function codeOf(source: string): string {
	return source
		.split("\n")
		.filter((line) => {
			const trimmed = line.trimStart();
			return !(
				trimmed.startsWith("//") ||
				trimmed.startsWith("*") ||
				trimmed.startsWith("/*")
			);
		})
		.join("\n");
}

/**
 * The four domains `patchQueryCachesFromEvent` writes. Deliberately not every
 * domain in the app: this guard covers what realtime touches, because that is
 * where a namespace split is invisible rather than merely wrong.
 */
const REALTIME_DOMAINS = [
	{
		domain: "Home run set (run.*, approval.*)",
		legacyHeads: ["os-home-run-set"],
		generated: [
			"homeRunSetQueryKey",
			"homeRunSetQueryOptions",
			"osQueryKeys.homeRunSet",
		],
	},
	{
		domain: "Home transcript (message.*)",
		legacyHeads: ["os-home-messages"],
		generated: [
			"homeMessagesQueryKey",
			"homeMessagesQueryOptions",
			"osQueryKeys.homeMessages",
		],
	},
	{
		domain: "Pending approvals (approval.*)",
		legacyHeads: ["os-approvals"],
		generated: ["pendingApprovalsQueryOptions", "osQueryKeys.approvals"],
	},
	{
		domain: "Canvas outputs (artifact.created)",
		legacyHeads: ["os-outputs", "os-output"],
		generated: [
			"osQueryKeys.outputs",
			"outputDetailQueryOptions",
			"canvasOutputsQueryOptions",
			"activeOutputLibraryQueryOptions",
			"commandPaletteOutputLibraryQueryOptions",
		],
	},
] as const;

/**
 * A hand-written key is an array literal whose head is the namespace string.
 * Anchoring on `["` is what keeps `outcome.invalidated.push("os-outputs")` — a
 * human-readable label, not a key — out of the result.
 */
function usesLegacyKey(code: string, heads: readonly string[]): boolean {
	return heads.some((head) => new RegExp(`\\[\\s*"${head}"`).test(code));
}

function usesGeneratedKey(code: string, tokens: readonly string[]): boolean {
	return tokens.some((token) =>
		new RegExp(`\\b${token.replace(/\./g, "\\.")}\\b`).test(code),
	);
}

describe("one key namespace per realtime domain", () => {
	const files = sourceFiles(SRC).map((filePath) => ({
		path: relative(SRC, filePath).split("\\").join("/"),
		code: codeOf(readFileSync(filePath, "utf8")),
	}));

	for (const { domain, legacyHeads, generated } of REALTIME_DOMAINS) {
		it(`keeps ${domain} in exactly one namespace`, () => {
			const legacyFiles = files
				.filter((file) => usesLegacyKey(file.code, legacyHeads))
				.map((file) => file.path);
			const generatedFiles = files
				.filter((file) => usesGeneratedKey(file.code, generated))
				.map((file) => file.path);
			const participants = [...legacyFiles, ...generatedFiles];

			// Vacuity guard: if a rename made both patterns miss, the split check
			// would pass while proving nothing.
			expect(participants.length).toBeGreaterThan(0);
			// And realtime must be one of the participants, or this module has
			// stopped writing a domain it is supposed to keep live.
			expect(participants).toContain("lib/realtime-projections.ts");

			const verdict =
				legacyFiles.length > 0 && generatedFiles.length > 0
					? `${domain} is SPLIT across both key namespaces. Hand-written: ${legacyFiles.join(
							", ",
						)} | generated: ${generatedFiles.join(
							", ",
						)}. Prefix matching cannot cross between them, so whichever half realtime does not write renders stale forever. Move every listed file in ONE commit, or move none.`
					: `${domain}: one namespace`;
			expect(verdict).toBe(`${domain}: one namespace`);
		});
	}
});
