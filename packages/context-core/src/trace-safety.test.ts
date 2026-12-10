import { expect, it } from "vite-plus/test";
import {
	TEDIX_REDACTED as R,
	redactBundleFile,
	redactValue,
	scrubKnownSecrets,
	scrubText,
} from "./trace-safety";

it("redacts sensitive keys and embedded secret shapes but keeps token accounting", () => {
	expect(
		redactValue({
			maxTokens: 4096,
			apiKey: "sk_live_abcdef0123456789",
			note: "use Bearer abc123 to auth",
		}),
	).toEqual({ maxTokens: 4096, apiKey: R, note: `use Bearer ${R} to auth` });
	expect(scrubText("key=sk_live_0123456789abcdef done")).toBe(`key=${R} done`);
	expect(
		scrubKnownSecrets("tok=ABCDEF and ABCDEFGHIJ longer", [
			"ABCDEF",
			"ABCDEFGHIJ",
		]),
	).toBe(`tok=${R} and ${R} longer`);
});

it("fails closed without emitting raw content when bundle redaction throws", () => {
	const file = redactBundleFile("prompt.json", {
		evil: BigInt(1),
		secretText: "Bearer rawtoken.here",
	});
	expect(file.redactionFailed).toBe(true);
	expect(file.content).not.toContain("rawtoken");
});
