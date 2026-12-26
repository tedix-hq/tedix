import { describe, expect, it } from "vite-plus/test";
import {
	buildCredentialErrorData,
	buildCredentialErrorMessage,
} from "./credential-errors";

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

it.each([
	[404, "tenant-first", "admin", "not_configured"],
	[422, "user-first", "account", "needs_reauth"],
] as const)(
	"keeps the recovery link and agent guidance aligned for %s",
	(status, preference, path, state) => {
		const result = buildCredentialErrorData(
			{ status, token: null },
			{
				providerId: "example",
				connectionInstanceId: "named",
				scope: "hybrid",
				preference,
			},
		);
		const setupUrl = `/${path}/connections?connect=example&connectionInstanceId=named`;
		expect(result).toMatchObject({ capability: { state, setupUrl } });
		expect(result.error).toContain(setupUrl);
		expect(result.error).not.toContain(
			path === "admin" ? "/account/" : "/admin/",
		);
	},
);
it("does not ask for a new connection during a temporary outage", () => {
	expect(
		buildCredentialErrorData(
			{ status: 503, token: null, retryable: true, detail: "Try again" },
			{ providerId: "example" },
		),
	).toEqual({ error: "Try again", retryable: true });
});
