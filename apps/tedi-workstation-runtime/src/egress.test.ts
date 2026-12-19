import assert from "node:assert/strict";
import { TediRuntimeEventKindSchema } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { outboundEgressHandler } from "./egress";
import { flushEgressAuditWrites } from "./egress-audit";
import type {
	WorkstationEgressContext,
	WorkstationRouteBroker,
} from "./egress-types";

const githubRefs = "https://github.com/tedix/tedix.git/info/refs";

function githubRoute() {
	return {
		credentialProvider: "github_app" as const,
		githubInstallationId: 987,
		githubRepository: "tedix/tedix",
		githubRepositoryId: 123,
		hosts: ["github.com"],
		id: "github-git-transport",
		ports: [443],
		proxyRef: "workstation-egress-proxy",
	};
}

function eventEnv(brokerFetch?: WorkstationRouteBroker["fetch"]) {
	return {
		API_SERVICE: {
			fetch: vi.fn(async (_request: Request) => new Response("{}")),
		},
		ENVIRONMENT: "test",
		WORKSTATION_EGRESS_PROXY: brokerFetch && { fetch: brokerFetch },
	};
}

function eventCtx(
	overrides: Record<string, unknown> = {},
): WorkstationEgressContext {
	return {
		className: "TediWorkstationRuntimeSandbox",
		containerId: "tedi_test",
		params: {
			attemptId: "attempt_test",
			kernelRunId: "kernel_run_test",
			leaseId: "lease_test",
			organizationId: "org_test",
			tediId: "tedi_test",
			traceBundleId: "trace_bundle_test",
			traceId: "trace_test",
			workstationId: "ws_test",
			...overrides,
		},
	};
}

async function auditEvent(env: ReturnType<typeof eventEnv>) {
	expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);
	const request = env.API_SERVICE.fetch.mock.lastCall?.[0];
	assert(request, "Expected an audit request");
	return {
		body: JSON.parse(await request.text()),
		headers: request.headers,
		url: request.url,
	};
}

describe("outboundEgressHandler", () => {
	/** Handler + audit flush: audit writes are detached from the hot path, so
	 * tests drain them before asserting on recordEvent calls/warns. */
	async function runEgressHandler(
		...args: Parameters<typeof outboundEgressHandler>
	): Promise<Response> {
		const res = await outboundEgressHandler(...args);
		await flushEgressAuditWrites();
		return res;
	}

	beforeEach(() => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(
			new Error("Unexpected direct egress"),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("replaces container credentials and audits only the injected header reference", async () => {
		const fetchSpy = vi.mocked(fetch).mockResolvedValue(new Response("ok"));
		const env = eventEnv();
		const ctx = eventCtx({
			tedixAllowedHosts: ["api.vendor.com"],
			tedixInjectedHeaders: [
				{
					header: "Authorization",
					hosts: ["api.vendor.com"],
					secretRef: "VENDOR_API_KEY",
					value: "Bearer vendor-secret",
				},
			],
		});

		await runEgressHandler(
			new Request("https://api.vendor.com/v1", {
				headers: { Authorization: "Bearer container-supplied" },
			}),
			env,
			ctx,
		);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const forwarded = fetchSpy.mock.lastCall?.[0];
		assert(forwarded instanceof Request, "Expected a forwarded Request");
		expect(forwarded.headers.get("Authorization")).toBe("Bearer vendor-secret");
		const { body } = await auditEvent(env);
		expect(body.json.payload.injectedHeaders).toEqual([
			{ header: "Authorization", secretRef: "VENDOR_API_KEY" },
		]);
		const serialized = JSON.stringify(body);
		expect(serialized).not.toContain("vendor-secret");
		expect(serialized).not.toContain("container-supplied");
	});

	it.each([
		["http://169.254.169.254/", "private_network"],
		["https://app.tedix.dev/", "internal_service"],
	])("blocks %s even when the allowlist matches", async (url, reason) => {
		const env = eventEnv();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const host = new URL(url).hostname;
		const res = await runEgressHandler(
			new Request(url),
			env,
			eventCtx({ tedixAllowedHosts: ["*"] }),
		);
		expect(res.status).toBe(403);
		expect(fetch).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			`[workstation-egress] decision=deny host=${host} reason=${reason}`,
		);
		const { body } = await auditEvent(env);
		expect(body.json).toMatchObject({
			kind: "workstation.egress.deny",
			payload: { host, reason },
		});
	});

	it("records a sanitized allow event with request-scoped trace correlation", async () => {
		vi.mocked(fetch).mockResolvedValue(new Response("ok"));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const env = eventEnv();

		await runEgressHandler(
			new Request("https://api.github.com/private-path?token=secret", {
				headers: {
					Authorization: "Bearer secret",
					"X-Tedix-Workstation-Trace-Id": "request_trace_test",
				},
				method: "POST",
			}),
			env,
			eventCtx(),
		);

		const { url, headers, body } = await auditEvent(env);
		expect(log).toHaveBeenCalledWith(
			"[workstation-egress] decision=allow host=api.github.com reason=ok",
		);
		expect(url).toBe("https://api/rpc/cognitiveRuntime/recordEvent");
		expect(headers.get("X-Service-Binding")).toBe("true");
		expect(headers.get("X-Tedix-Org-Id")).toBe("org_test");
		expect(headers.get("X-Tedix-Tedi-Id")).toBe("tedi_test");
		expect(TediRuntimeEventKindSchema.parse(body.json.kind)).toBe(
			"workstation.egress.allow",
		);
		expect(body.json).toMatchObject({
			tediId: "tedi_test",
			runId: "kernel_run_test",
			payload: {
				host: "api.github.com",
				method: "POST",
				protocol: "https",
				traceId: "request_trace_test",
			},
			runtime: {
				metadata: {
					kernelRunId: "kernel_run_test",
					traceBundleId: "trace_bundle_test",
					traceId: "request_trace_test",
				},
			},
		});
		const serialized = JSON.stringify(body);
		expect(serialized).not.toContain("/private-path");
		expect(serialized).not.toContain("token=secret");
		expect(serialized).not.toContain("Authorization");
		expect(serialized).not.toContain("Bearer secret");
	});

	it.each([
		["outside the allowlist", { tedixAllowedHosts: ["api.github.com"] }],
		[
			"explicitly denied despite an allowlist match",
			{
				tedixAllowedHosts: ["*"],
				tedixDeniedHosts: ["example.com"],
			},
		],
	])(
		"blocks and audits a public host %s in deny_only mode",
		async (_case, policy) => {
			const env = eventEnv();
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

			const res = await runEgressHandler(
				new Request("https://example.com/some/path?token=secret"),
				env,
				eventCtx({ ...policy, tedixEgressLoggingMode: "deny_only" }),
			);

			expect(res.status).toBe(403);
			expect(fetch).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(
				"[workstation-egress] decision=deny host=example.com reason=blocked_host",
			);
			const { body } = await auditEvent(env);
			expect(body.json).toMatchObject({
				kind: "workstation.egress.deny",
				payload: { host: "example.com", reason: "blocked_host" },
			});
			expect(JSON.stringify(body)).not.toContain("token=secret");
			expect(JSON.stringify(body)).not.toContain("/some/path");
		},
	);

	it.each([
		["missing route", [], "proxy_route_required"],
		["missing broker binding", [githubRoute()], "proxy_route_unavailable"],
	] as const)(
		"blocks direct GitHub egress with %s",
		async (_case, routes, reason) => {
			const env = eventEnv();
			const res = await runEgressHandler(
				new Request(githubRefs),
				env,
				eventCtx({
					tedixAllowedHosts: ["github.com"],
					tedixProxyRequiredHosts: ["github.com"],
					tedixProxyRoutes: routes,
				}),
			);
			expect(res.status).toBe(403);
			expect(fetch).not.toHaveBeenCalled();
			const { body } = await auditEvent(env);
			expect(body.json.payload.reason).toBe(reason);
		},
	);

	it("forwards only server-side GitHub App scope and audit context", async () => {
		const brokerFetch = vi.fn(
			async (_request: Request) => new Response("github ok"),
		);

		const res = await runEgressHandler(
			new Request(githubRefs, {
				headers: {
					"X-Tedix-Workstation-Egress-Organization-Id": "forged-org",
					"X-Tedix-Workstation-Egress-Proxy-Credential": "forged-secret",
					"X-Tedix-Workstation-Egress-Route-Credential-Header": "Authorization",
				},
			}),
			eventEnv(brokerFetch),
			eventCtx({ tedixProxyRoutes: [githubRoute()] }),
		);

		expect(await res.text()).toBe("github ok");
		const forwarded = brokerFetch.mock.lastCall?.[0];
		assert(forwarded, "Expected a GitHub broker request");
		expect(Object.fromEntries(forwarded.headers)).toMatchObject({
			"x-tedix-workstation-egress-credential-provider": "github_app",
			"x-tedix-workstation-egress-github-repository": "tedix/tedix",
			"x-tedix-workstation-egress-github-repository-id": "123",
			"x-tedix-workstation-egress-github-installation-id": "987",
			"x-tedix-workstation-egress-attempt-id": "attempt_test",
			"x-tedix-workstation-egress-organization-id": "org_test",
			"x-tedix-workstation-egress-tedi-id": "tedi_test",
		});
		expect(
			forwarded.headers.has("X-Tedix-Workstation-Egress-Proxy-Credential"),
		).toBe(false);
		expect(
			forwarded.headers.has(
				"X-Tedix-Workstation-Egress-Route-Credential-Header",
			),
		).toBe(false);
	});

	it("forwards the exact Artifacts repository scope through the broker", async () => {
		const host = `${"a".repeat(32)}.artifacts.cloudflare.net`;
		const brokerFetch = vi.fn(async (_request: Request) => new Response("ok"));
		await runEgressHandler(
			new Request(
				`https://${host}/git/example-namespace/sample-theme.git/info/refs?service=git-upload-pack`,
				{
					headers: {
						"X-Tedix-Workstation-Egress-Artifacts-Repository-Path":
							"/git/forged/repo.git",
					},
				},
			),
			eventEnv(brokerFetch),
			eventCtx({
				tedixProxyRoutes: [
					{
						credentialProvider: "artifacts_token",
						artifactsRepositoryPath: "/git/example-namespace/sample-theme.git",
						hosts: [host],
						id: "artifacts-git-transport",
						ports: [443],
						proxyRef: "workstation-egress-proxy",
					},
				],
			}),
		);
		const forwarded = brokerFetch.mock.lastCall?.[0];
		assert(forwarded, "Expected an Artifacts broker request");
		expect(Object.fromEntries(forwarded.headers)).toMatchObject({
			"x-tedix-workstation-egress-artifacts-repository-path":
				"/git/example-namespace/sample-theme.git",
			"x-tedix-workstation-egress-credential-provider": "artifacts_token",
		});
	});

	it("fails closed without leaking GitHub request data when the broker throws", async () => {
		const brokerFetch = vi.fn(async () => {
			throw new Error("boom token=secret /info/refs", {
				cause: new TypeError("nested token=secret"),
			});
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const env = eventEnv(brokerFetch);
		const res = await runEgressHandler(
			new Request(`${githubRefs}?token=secret`),
			env,
			eventCtx({ tedixProxyRoutes: [githubRoute()] }),
		);
		expect(res.status).toBe(502);
		expect(fetch).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			"[workstation-egress] route_broker=failed",
			expect.objectContaining({
				exception: { type: "Error", cause: { type: "TypeError" } },
			}),
		);
		const { body } = await auditEvent(env);
		expect(body.json).toMatchObject({
			kind: "workstation.egress.deny",
			payload: { reason: "route_broker_failed" },
		});
		const evidence = JSON.stringify([body, warn.mock.calls]);
		expect(evidence).not.toContain("token=secret");
		expect(evidence).not.toContain("/info/refs");
	});

	it("passes through a broker denial and attributes it to the route", async () => {
		const denied = new Response("broker denied", { status: 403 });
		const env = eventEnv(async () => denied);
		const res = await runEgressHandler(
			new Request(githubRefs),
			env,
			eventCtx({ tedixProxyRoutes: [githubRoute()] }),
		);
		expect(res).toBe(denied);
		const { body } = await auditEvent(env);
		expect(body.json).toMatchObject({
			kind: "workstation.egress.deny",
			payload: {
				brokerStatus: 403,
				egressRoute: { id: "github-git-transport" },
				reason: "route_broker_denied",
			},
		});
	});

	it("blocks matching header injection rules when the secret is unresolved", async () => {
		const env = eventEnv();
		const ctx = eventCtx({
			tedixAllowedHosts: ["api.vendor.com"],
			tedixHeaderInjectionFailures: [
				{
					header: "X-Vendor-Key",
					hosts: ["api.vendor.com"],
					reason: "missing_secret",
					secretRef: "MISSING_VENDOR_KEY",
				},
			],
		});

		const res = await runEgressHandler(
			new Request("https://api.vendor.com/v1"),
			env,
			ctx,
		);

		expect(res.status).toBe(403);
		expect(fetch).not.toHaveBeenCalled();
		const { body } = await auditEvent(env);
		expect(body.json.payload).toMatchObject({
			blockedHeaderInjections: [{ secretRef: "MISSING_VENDOR_KEY" }],
			reason: "missing_secret",
		});
	});

	it.each(["allowedHosts", "deniedHosts"])(
		"fails closed when retired %s params are supplied",
		async (legacyKey) => {
			const env = eventEnv();
			const res = await runEgressHandler(
				new Request("https://example.com/"),
				env,
				eventCtx({ [legacyKey]: ["example.com"] }),
			);

			expect(res.status).toBe(403);
			expect(fetch).not.toHaveBeenCalled();
			const { body } = await auditEvent(env);
			expect(body.json.payload.reason).toBe("legacy_host_policy_params");
		},
	);

	it("passes through allow-listed HTTP without logs or events in deny_only mode", async () => {
		const upstream = new Response("ok");
		vi.mocked(fetch).mockResolvedValue(upstream);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const env = eventEnv();

		const request = new Request("http://example.com/");
		const res = await runEgressHandler(
			request,
			env,
			eventCtx({
				tedixAllowedHosts: ["example.com"],
				tedixEgressLoggingMode: "deny_only",
			}),
		);

		expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
		expect(res).toBe(upstream);
		expect(env.API_SERVICE.fetch).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalledWith(
			expect.stringContaining("[workstation-egress] decision=allow"),
		);
	});

	it("records failed allowed responses under deny_only without leaking or consuming bytes", async () => {
		const response = new Response("private response body", {
			status: 429,
			headers: {
				"retry-after": "60",
				server: "GitHub.com",
				"x-github-request-id": "A123:B456:C789:D012:E345",
				"cf-ray": "0123456789abcdef-AMS",
				"x-ratelimit-remaining": "0",
				"set-cookie": "private-cookie",
				"x-secret": "private-header",
			},
		});
		vi.mocked(fetch).mockResolvedValue(response);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const env = eventEnv();
		const returned = await runEgressHandler(
			new Request("https://github.com/private-path?token=private-query", {
				headers: { Authorization: "Bearer private-authorization" },
			}),
			env,
			eventCtx({ tedixEgressLoggingMode: "deny_only" }),
		);
		expect(returned).toBe(response);
		expect(returned.bodyUsed).toBe(false);
		const { body } = await auditEvent(env);
		expect(body.json.kind).toBe("workstation.egress.allow");
		expect(body.json.payload).toMatchObject({
			decision: "allow",
			outcome: "upstream_failed",
			upstreamStatus: 429,
			authorizationHeaderPresent: true,
			leaseId: "lease_test",
			responseHeaders: {
				"retry-after": "60",
				server: "github.com",
				"x-github-request-id": "A123:B456:C789:D012:E345",
				"cf-ray": "0123456789abcdef-AMS",
				"x-ratelimit-remaining": "0",
			},
		});
		const emitted = JSON.stringify([body, warn.mock.calls]);
		for (const secret of [
			"private response body",
			"private-cookie",
			"private-header",
			"private-path",
			"private-query",
			"private-authorization",
		])
			expect(emitted).not.toContain(secret);
	});
	it("drops arbitrary or oversized attribution values", async () => {
		vi.mocked(fetch).mockResolvedValue(
			new Response(null, {
				status: 503,
				headers: {
					"retry-after": "9999999999999999999",
					server: "secret-server",
					"x-github-request-id": "secret-id",
					"cf-ray": "secret-ray",
					"x-ratelimit-reset": "1e99",
				},
			}),
		);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const env = eventEnv();
		await runEgressHandler(
			new Request("https://github.com/"),
			env,
			eventCtx({ tedixEgressLoggingMode: "deny_only" }),
		);
		const { body } = await auditEvent(env);
		expect(body.json.payload.responseHeaders).toEqual({});
		expect(body.json.payload.authorizationHeaderPresent).toBe(false);
	});
	it("does not delay a failed response for its detached audit write", async () => {
		const response = new Response(null, { status: 429 });
		vi.mocked(fetch).mockResolvedValue(response);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		let finish!: (response: Response) => void;
		const env = eventEnv();
		env.API_SERVICE.fetch.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const returned = await outboundEgressHandler(
			new Request("https://github.com/"),
			env,
			eventCtx({ tedixEgressLoggingMode: "deny_only" }),
		);
		expect(returned).toBe(response);
		await vi.waitFor(() =>
			expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1),
		);
		finish(new Response("{}"));
		await flushEgressAuditWrites();
	});

	it("returns the upstream response even if audit fails and logs no exception secrets", async () => {
		const env = eventEnv();
		env.API_SERVICE.fetch.mockRejectedValue(
			new Error("secret authorization header", {
				cause: new TypeError("nested secret token"),
			}),
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const upstream = new Response("ok");
		vi.mocked(fetch).mockResolvedValue(upstream);

		const response = await runEgressHandler(
			new Request("https://api.github.com/repos"),
			env,
			eventCtx(),
		);
		expect(response).toBe(upstream);
		expect(warn).toHaveBeenCalledWith(
			"[workstation-egress] durable_event=failed",
			expect.objectContaining({
				exception: { type: "Error", cause: { type: "TypeError" } },
			}),
		);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
	});
});
