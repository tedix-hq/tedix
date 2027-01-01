import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { describe, expect, it } from "vite-plus/test";
import {
	buildCredentialErrorData,
	buildCredentialErrorMessage,
} from "./credential-errors";
import { fetchOrgConnectionToken } from "./credential-token-lookup";
import type { ToolExecutionContext } from "./handler-types";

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
				detail: `${"x".repeat(400)} Not granted for this connection. Refused by "All accounts of this app"`,
			},
			"user",
		);

		expect(message).toContain("The account owner can allow it in My accounts");
		expect(message).toContain('in the list "All accounts of this app"');
	});
});

const shared = "/admin/connections?connect=example";
const personal = "/account/connections?connect=example";

it("releases only the exact reviewed default workspace credential", async () => {
	const reviewed = {
		scope: "tenant",
		organizationId: "org-example",
		providerId: "example",
		accountRevisionDigest: "a".repeat(64),
	};
	for (const selectedCredential of [
		reviewed,
		{ ...reviewed, accountRevisionDigest: "b".repeat(64) },
		{
			...reviewed,
			connectionInstanceId: "10101010-1010-4010-8010-101010101010",
		},
	]) {
		const result = await fetchOrgConnectionToken(
			{
				config: {},
				requestMeta: { "tedix/expectedDefaultWorkspaceAccount": reviewed },
				env: {
					API_SERVICE: {
						fetch: async (request: Request) => {
							expect(await request.json()).toMatchObject({
								json: { includeAccountRevision: true },
							});
							return Response.json({
								json: { accessToken: "fixture-token", selectedCredential },
							});
						},
					},
				},
			} as unknown as ToolExecutionContext<ToolConfig>,
			"example",
			"org-example",
			"tenant",
		);
		expect(result.token).toBe(
			selectedCredential === reviewed ? "fixture-token" : null,
		);
	}
});

it.each([
	["user", undefined, 404, [personal]],
	["tenant", undefined, 422, [shared]],
	["hybrid", ["tenant"], 422, [shared]],
	["hybrid", ["user"], 422, [personal]],
	["hybrid", ["tenant"], 404, [shared]],
	["hybrid", ["user", "tenant"], 404, [personal, shared]],
	["hybrid", undefined, 422, [shared, personal]],
] as const)(
	"sends a %s tool whose lookup named %s (%s) only to accounts that can fix it",
	async (scope, accountScopes, status, links) => {
		const lookup = await fetchOrgConnectionToken(
			{
				config: {},
				env: {
					API_SERVICE: {
						fetch: async () =>
							Response.json(
								{ json: { message: "Refused", data: { accountScopes } } },
								{ status },
							),
					},
				},
			} as unknown as ToolExecutionContext<ToolConfig>,
			"example",
			"org-example",
			scope,
		);
		const result = buildCredentialErrorData(lookup, {
			providerId: "example",
			scope,
		});
		expect(result).toMatchObject({
			capability: {
				state: status === 422 ? "needs_reauth" : "not_configured",
				setupUrl: links[0],
			},
		});
		for (const link of [shared, personal])
			expect(result.error.includes(link)).toBe(
				(links as readonly string[]).includes(link),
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
