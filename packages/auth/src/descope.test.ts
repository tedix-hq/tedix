import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { checkUserTenantMembership, createDescopeClient } from "./descope";
import { deleteTenantTokens } from "./stored-connection-tokens.ts";

const env = {
	DESCOPE_PROJECT_ID: "P3fictional",
	DESCOPE_MANAGEMENT_KEY: "fictional-key",
	DESCOPE_BASE_URL: "https://identity.example.com",
};
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function installTransport(respond: () => Promise<Response>) {
	vi.stubGlobal("fetch", (input: RequestInfo | URL) =>
		String(input).includes("/license")
			? Promise.resolve(new Response("{}"))
			: respond(),
	);
}

describe("Descope SDK transport", () => {
	it("logs an authorization failure without exposing the provider's response body", async () => {
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		installTransport(
			async () =>
				new Response(
					JSON.stringify({
						errorCode: "E151002",
						errorDescription: "private-secret",
						accessToken: "private-secret",
					}),
					{ status: 401, statusText: "Unauthorized" },
				),
		);
		await createDescopeClient(
			env,
		).management.outboundApplication.fetchTenantToken(
			"provider-example",
			"tenant-example",
			{ forceRefresh: false },
		);
		expect(errorLog).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ status: 401, providerErrorCode: "E151002" }),
		);
		expect(JSON.stringify(errorLog.mock.calls)).not.toContain("private-secret");
	});

	it.each([
		{ contentLength: "16385", expectedPulls: 0, deadline: false },
		{ contentLength: "16384", expectedPulls: 2, deadline: true },
	])(
		"cancels and reports an oversized error body with Content-Length $contentLength",
		async ({ contentLength, expectedPulls, deadline }) => {
			const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
			const encoder = new TextEncoder();
			const json = JSON.stringify({
				errorCode: "E151103",
				errorDescription: "é".repeat(8192),
			});
			const bytes = encoder.encode(json);
			const chunks = [bytes.subarray(0, 16384), bytes.subarray(16384)];
			const pull = vi.fn(
				(controller: ReadableStreamDefaultController<Uint8Array>) => {
					const chunk = chunks.shift();
					if (chunk) controller.enqueue(chunk);
					else controller.close();
				},
			);
			const cancel = vi.fn();
			installTransport(
				async () =>
					new Response(
						new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
						{
							status: 404,
							headers: { "Content-Length": contentLength },
						},
					),
			);

			const result = await createDescopeClient(
				env,
				deadline
					? { deadline: Date.now() + 5_000, idempotent: true }
					: undefined,
			).management.outboundApplication.fetchTenantToken(
				"provider-example",
				"tenant-example",
				{ forceRefresh: false },
			);
			expect(result).toMatchObject({ ok: false, code: 404 });
			expect(pull).toHaveBeenCalledTimes(expectedPulls);
			expect(cancel).toHaveBeenCalledOnce();
			expect(errorLog).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ status: 404 }),
			);
		},
	);

	it("leaves a missing stored token to the caller without an error log", async () => {
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		installTransport(
			async () =>
				new Response(JSON.stringify({ errorCode: "E151103" }), {
					status: 401,
				}),
		);
		const result = await createDescopeClient(
			env,
		).management.outboundApplication.fetchToken(
			"provider-example",
			"user-example",
			undefined,
			{ forceRefresh: false },
		);
		expect(result.error?.errorCode).toBe("E151103");
		expect(errorLog).not.toHaveBeenCalled();
	});
});

describe("checkUserTenantMembership", () => {
	it.each([
		{ status: "disabled", expected: false },
		{ status: "enabled", expected: true },
	])(
		"returns $expected when a tenant member's status is $status",
		async ({ status, expected }) => {
			installTransport(async () =>
				Response.json({
					user: {
						status,
						userTenants: [{ tenantId: "org_example" }],
					},
				}),
			);

			await expect(
				checkUserTenantMembership(env, "user-example", "org_example"),
			).resolves.toBe(expected);
		},
	);
});

describe("Descope mutation results", () => {
	it.each([{ code: 404 }, { code: 401, error: { errorCode: "E151103" } }])(
		"skips deletion when a $code lookup reports no stored tenant token",
		async (response) => {
			const remove = vi.fn();
			const client = {
				management: {
					outboundApplication: {
						fetchTenantToken: vi
							.fn()
							.mockResolvedValue({ ok: false, ...response }),
						deleteTokenById: remove,
					},
				},
			};

			await expect(
				deleteTenantTokens(
					client as never,
					"provider-example",
					"tenant-example",
				),
			).resolves.toBe(false);
			expect(remove).not.toHaveBeenCalled();
		},
	);

	const failure = {
		ok: false,
		code: 401,
	};
	it("does not delete tokens after a failed lookup and surfaces a failed delete", async () => {
		const remove = vi.fn().mockResolvedValue(failure);
		const lookup = vi.fn().mockResolvedValue(failure);
		const client = {
			management: {
				outboundApplication: {
					fetchTenantToken: lookup,
					deleteTokenById: remove,
				},
			},
		};
		await expect(
			deleteTenantTokens(client as never, "provider-example", "tenant-example"),
		).rejects.toThrow();
		expect(remove).not.toHaveBeenCalled();
		lookup.mockResolvedValue({ ok: true, data: { id: "token-example" } });
		await expect(
			deleteTenantTokens(client as never, "provider-example", "tenant-example"),
		).rejects.toThrow();
		expect(remove).toHaveBeenCalledWith("token-example");
	});

	it("does not delete the latest tenant token when it belongs to a named account", async () => {
		const remove = vi.fn();
		const client = {
			management: {
				outboundApplication: {
					fetchTenantToken: vi.fn().mockResolvedValue({
						ok: true,
						data: {
							id: "named-token",
							externalIdentifier: "tedix_12345678-1234-4234-9234-123456789abc",
						},
					}),
					deleteTokenById: remove,
				},
			},
		};

		await expect(
			deleteTenantTokens(client as never, "provider-example", "tenant-example"),
		).resolves.toBe(false);

		expect(remove).not.toHaveBeenCalled();
	});
});
