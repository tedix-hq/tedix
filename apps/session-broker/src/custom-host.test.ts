import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";
import { CustomHostMismatchError } from "./custom-host";
import { OsSessionBroker } from "./surface-brokers";
import type { BrokerEnv } from "./env";

const customHost = { organizationId: "org-acme", tenantId: "T-acme" };
const targetOrigin = "https://share.example.com";
const stateHash = `sha256-${"a".repeat(43)}`;
const codeHash = `sha256-${"b".repeat(43)}`;

function api(claim: Record<string, unknown>) {
	return {
		fetch: vi.fn(async (request: Request) => {
			expect(new URL(request.url).pathname).toBe(
				"/rpc/osTenant/resolveHostname",
			);
			expect(request.headers.get("X-Service-Binding")).toBe("true");
			expect(request.headers.get("Authorization")).toBeNull();
			expect(request.headers.get("Cookie")).toBeNull();
			expect(await request.json()).toEqual({
				json: { hostname: "share.example.com" },
			});
			return Response.json({ json: claim });
		}),
	};
}
const active = {
	provisioned: true,
	organizationId: customHost.organizationId,
	descopeTenantId: customHost.tenantId,
};

function create(service = api(active)) {
	const broker = new OsSessionBroker(createExecutionContext(), {
		...env,
		API_SERVICE: service,
	} as BrokerEnv);
	return broker.createIntent({
		customHost,
		targetOrigin,
		stateHash,
		operation: "issue_session",
		redirectPath: "/s/permanent-link",
		tenantId: customHost.tenantId,
	});
}

describe("custom-host broker authorization", () => {
	it("persists the custom host and redirect path on the pending intent", async () => {
		const created = await create();
		const pending = await env.SESSION_INTENTS.getByName(
			created.intentId,
		).readPending();
		expect(pending?.customHost).toEqual(customHost);
		expect(pending?.redirectPath).toBe("/s/permanent-link");
	});

	it.each([
		{ ...active, provisioned: false },
		{ ...active, organizationId: "org-other" },
		{ ...active, descopeTenantId: "T-other" },
		{ ...active, identityProvider: "oidc" },
	])(
		"refuses creation when claim is not an exact active match: %j",
		async (claim) => {
			await expect(create(api(claim))).rejects.toThrow(CustomHostMismatchError);
		},
	);

	it.each([
		{ scenario: "matching claim", claim: active },
		{ scenario: "timeout", claim: active, failure: "timeout" },
		{ scenario: "service unavailable", claim: active, failure: "unavailable" },
		{
			scenario: "wrong organization",
			claim: { ...active, organizationId: "org-other" },
		},
	])(
		"rechecks the stored claim at exchange: $scenario",
		async ({ claim, failure }) => {
			const created = await create();
			const stub = env.SESSION_INTENTS.getByName(created.intentId);
			const codeExpiresAt = Math.floor(Date.now() / 1000) + 30;
			await stub.storeSessionGrant({
				codeHash,
				codeExpiresAt,
				sessionExpiresAt: Math.floor(Date.now() / 1000) + 600,
				sessionJwt: "secret-session",
				subject: "user-acme",
				tenantId: customHost.tenantId,
			});
			await runInDurableObject(stub, async (instance) => {
				const service = api(claim);
				const original = instance["env"].API_SERVICE;
				instance["env"].API_SERVICE = service as typeof original;
				try {
					const input = {
						customHost,
						targetOrigin,
						stateHash,
						tenantId: customHost.tenantId,
						intentId: created.intentId,
						code: "c".repeat(43),
					};
					if (claim === active && !failure) {
						expect(await instance.exchange(input, "os", stateHash)).toBeNull();
						expect(
							await instance.exchange(input, "os", codeHash, codeExpiresAt),
						).toBeNull();
						expect(service.fetch).not.toHaveBeenCalled();

						for (const binding of [
							{ ...customHost, organizationId: "org-other" },
							{ ...customHost, tenantId: "T-other" },
						]) {
							expect(
								await instance.exchange(
									{ ...input, customHost: binding },
									"os",
									codeHash,
								),
							).toBeNull();
						}
					}
					if (failure === "timeout") {
						service.fetch.mockRejectedValueOnce(new Error("RPC timed out"));
					} else if (failure === "unavailable") {
						service.fetch.mockResolvedValueOnce(
							new Response("Unavailable", { status: 503 }),
						);
					}
					const session = expect.objectContaining({
						kind: "session",
						tenantId: customHost.tenantId,
						sessionJwt: "secret-session",
					});
					expect(await instance.exchange(input, "os", codeHash)).toEqual(
						claim === active && !failure ? session : null,
					);

					// A healthy lookup can redeem a grant only if the first check
					// failed temporarily. A mismatch must remain terminal.
					service.fetch.mockClear().mockImplementation(api(active).fetch);
					expect(await instance.exchange(input, "os", codeHash)).toEqual(
						failure ? session : null,
					);
					if (!failure) expect(service.fetch).not.toHaveBeenCalled();
				} finally {
					instance["env"].API_SERVICE = original;
				}
			});
		},
	);

	it("fails closed on service failure", async () => {
		const service = api(active);
		service.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
		await expect(create(service)).rejects.toThrow();
	});
});
