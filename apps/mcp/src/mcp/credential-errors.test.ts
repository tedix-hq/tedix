import { describe, expect, it } from "vite-plus/test";
import { buildCredentialErrorMessage } from "./credential-errors";

describe("buildCredentialErrorMessage", () => {
	it("collapses and caps a 10 KB upstream error detail", () => {
		const message = buildCredentialErrorMessage({
			token: null,
			status: 500,
			detail: `  Bad\n\t gateway\n${"x".repeat(10_224)}`,
		});

		expect(message).toMatch(
			/^Connection credential lookup failed \(status 500\): Bad gateway x+\.\.\.$/,
		);
		expect(message.length).toBeLessThan(400);
	});

	it("keeps personal grant-denial guidance when the match is beyond the display limit", () => {
		const message = buildCredentialErrorMessage(
			{
				token: null,
				status: 403,
				detail: `${"x".repeat(400)} Not granted for this connection`,
			},
			"user",
		);

		expect(message).toContain("The account owner can allow it in My accounts");
	});
});
