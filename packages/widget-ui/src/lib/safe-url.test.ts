/**
 * URL-scheme allowlist tests.
 *
 * Written against the obfuscation cases specifically, because that is the part
 * of a scheme filter that is normally wrong: a naive
 * `startsWith("javascript:")` check passes every one of the `rejects
 * obfuscated` cases below, and so does a lowercase-and-trim check for half of
 * them.
 */

import { describe, expect, it } from "vite-plus/test";
import { isSafeLinkHref, safeLinkHref } from "./safe-url";

describe("safeLinkHref", () => {
	it("rejects javascript: in every obfuscated form", () => {
		const hostile = [
			"javascript:alert(1)",
			// Mixed / upper case — the parser lowercases the scheme.
			"JavaScript:alert(1)",
			"JAVASCRIPT:alert(1)",
			// Leading whitespace and C0 controls: stripped by the URL parser
			// before the scheme is read, exactly as a browser would.
			"  javascript:alert(1)",
			"\tjavascript:alert(1)",
			"\njavascript:alert(1)",
			"\rjavascript:alert(1)",
			"\u0001javascript:alert(1)",
			"\u000Bjavascript:alert(1)",
			// Embedded tab / newline inside the scheme: removed by the parser,
			// so this IS `javascript:` and must be rejected as such.
			"java\tscript:alert(1)",
			"java\nscript:alert(1)",
			"java\rscript:alert(1)",
			"jav\na\tscri\rpt:alert(1)",
			// Combination of the above.
			"  Java\nScript:alert(1)",
			// Not a parseable URL at all (internal NUL is not stripped, U+00A0
			// is not C0 whitespace) — rejected by failing to parse.
			"jav\u0000ascript:alert(1)",
			"\u00A0javascript:alert(1)",
		];
		for (const value of hostile) {
			expect(safeLinkHref(value), value).toBeUndefined();
			expect(isSafeLinkHref(value), value).toBe(false);
		}
	});
});
