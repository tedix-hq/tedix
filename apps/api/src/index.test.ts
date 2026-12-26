import { describe, expect, it, vi } from "vite-plus/test";

// The Vitest alias resolves this to the shared stub, which has every export the
// entrypoint graph reads. Only the entrypoint class needs its real fields here.
vi.mock("cloudflare:workers", async (importOriginal) => ({
	...(await importOriginal<typeof import("cloudflare:workers")>()),
	WorkerEntrypoint: class {
		constructor(
			readonly ctx: ExecutionContext,
			readonly env: CloudflareEnv,
		) {}
	},
}));
vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));

/**
 * Counts evaluations of `./worker-app`. The factory runs on first import, and
 * the entrypoint imports it only inside `loadApp()` — so this counter is a
 * direct measurement of whether a request paid for the app module graph.
 *
 * The health probe should never pay that cost, even when it checks Postgres.
 */
const h = vi.hoisted(() => ({
	evaluations: 0,
	accessChecks: 0,
	candidateAccessChecks: 0,
	identityInvalidations: 0,
	appBackground: undefined as Promise<void> | undefined,
	readAppliedPostgresMigrations: vi.fn(async () => [
		...REQUIRED_CORE_MIGRATIONS,
	]),
}));

vi.mock("@tedix/db/queries/migration-inspection", () => ({
	readAppliedPostgresMigrations: h.readAppliedPostgresMigrations,
}));

vi.mock("./http/mcp-app-discovery-app", () => ({
	default: { fetch: () => new Response("app discovery handler") },
}));

vi.mock("./http/mcp-session-auth-app", () => ({
	default: {
		fetch: (_request: Request, _env: CloudflareEnv, ctx: ExecutionContext) => {
			if (h.appBackground) ctx.waitUntil(h.appBackground);
			return new Response("session auth handler");
		},
	},
}));

vi.mock("./services/identity-cache-invalidation", () => ({
	invalidateIdentityCache: async () => {
		h.identityInvalidations++;
		return new Response(null, { status: 204 });
	},
}));

vi.mock("./services/work-repository-candidate-access", () => ({
	repositoryCandidateAccess: async () => {
		h.candidateAccessChecks++;
		return Response.json({ allowed: false, roles: {}, expiresAt: null });
	},
}));

vi.mock("./services/os-workspace-session-access", () => ({
	workspaceSessionAccess: async () => {
		h.accessChecks++;
		return Response.json({ roles: {} });
	},
}));

vi.mock("./worker-app", async () => {
	const { getServiceBindingPrincipal, correlatedServiceRequest } =
		await import("./service-principal");
	h.evaluations++;
	return {
		default: {
			fetch: (request: Request, _env: CloudflareEnv, ctx: ExecutionContext) => {
				if (h.appBackground) ctx.waitUntil(h.appBackground);
				return new Response("from worker-app", {
					status: 418,
					headers: {
						"X-Seen-Principal":
							getServiceBindingPrincipal(
								correlatedServiceRequest(request).request,
							) ?? "absent",
						"X-Seen-Service-Binding":
							request.headers.get("X-Service-Binding") ?? "absent",
					},
				});
			},
		},
	};
});

// The Durable Object exports pull the real kernel graph, which cannot evaluate
// under vitest. These tests only exercise the default fetch export.
vi.mock("./kernel/kernel-do", () => ({ KernelDOv4: class {} }));
vi.mock("./kernel/kernel-voice-do", () => ({ KernelVoiceDO: class {} }));
vi.mock("./services/machine-connection-do", () => ({
	MachineConnectionDO: class {},
}));
vi.mock("./kernel/kernel-voice-input-do", () => ({
	KernelVoiceInputDO: class {},
}));

import worker, { InternalEntrypoint, McpEntrypoint } from "./index";
import { REQUIRED_CORE_MIGRATIONS } from "./core-schema-migrations.generated";

const env = {
	CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
	TEDIX_FLEET_AUTHORITY_MODE: "disabled",
} as unknown as CloudflareEnv;
const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
const call = (url: string, init?: RequestInit) =>
	worker.fetch(new Request(url, init), env, ctx);

describe("apps/api entrypoint liveness short-circuit", () => {
	it("routes cold MCP session auth without loading the general app", async () => {
		const gateway = new McpEntrypoint(ctx, env);
		const response = await gateway.fetch(
			new Request("https://api/rpc/externalAgentIdentity/resolveSessionAuth", {
				method: "POST",
			}),
		);
		expect(await response.text()).toBe("session auth handler");
		expect(h.evaluations).toBe(0);
	});

	it("reports the deploy-time release SHA on /health", async () => {
		const res = await worker.fetch(
			new Request("https://api.tedix.dev/health"),
			{
				...env,
				GIT_SHA: "3cea01c4b3e07a325f08c9ccd6ca06fc5cb1b95a",
			} as unknown as CloudflareEnv,
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.deployedSha).toBe("3cea01c4b3e07a325f08c9ccd6ca06fc5cb1b95a");
	});

	it("names a missing fleet authority mode on /health", async () => {
		const res = await worker.fetch(
			new Request("https://api.tedix.dev/health"),
			{ CORE_STORE: "postgres" } as CloudflareEnv,
			ctx,
		);
		expect(res.status).toBe(503);
		expect(await res.json()).toMatchObject({
			error: "fleet_authority_mode_invalid",
			message: expect.stringContaining("TEDIX_FLEET_AUTHORITY_MODE"),
		});
	});

	it("does NOT short-circuit /health/skill-runtime", async () => {
		// The deploy lane compares this route against the runtime's own health
		// endpoint to catch a stale service binding, so it must reach the app.
		const res = await call("https://api.tedix.dev/health/skill-runtime");
		expect(res.status).toBe(418);
	});
});

it("acknowledges the MCP change record only after the queue accepts it, without waiting for Postgres", async () => {
	const recordId = "33333333-3333-4333-8333-333333333333";
	const organizationId = "org-example";
	const request = (headers: Record<string, string> = {}) =>
		new Request("https://api.test/rpc/audit/appendChangeRecord", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": organizationId,
				...headers,
			},
			body: JSON.stringify({
				json: {
					id: recordId,
					recordedAt: "2026-12-12T15:03:43.308Z",
					resource: "tool:update_example",
					operation: "update_example",
					actor: { id: "user-example", kind: "user", organizationId: "forged" },
					source: { surface: "mcp_gateway" },
					decision: {
						verdict: "allow",
						gate: "tool_scope",
						reason: "allowed",
						riskTier: "read",
						blastRadius: "none",
					},
					outcome: "applied",
					argsHash: "hash",
				},
			}),
		});

	const accepted = Promise.withResolvers<void>();
	const send = vi.fn(() => accepted.promise);
	const gateway = new McpEntrypoint(ctx, {
		CORE_STORE: "postgres",
		AUTOMATION_EVENTS: { send },
	} as unknown as CloudflareEnv);

	const forwarded = await gateway.fetch(
		request({ "X-Tedix-Mcp-Tool-Id": "update_example" }),
	);
	expect(forwarded.status).toBe(403);
	expect(send).not.toHaveBeenCalled();

	let acknowledged = false;
	const receipt = gateway.fetch(request()).then((response) => {
		acknowledged = true;
		return response;
	});
	await vi.waitFor(() =>
		expect(send).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				kind: "gateway_change_record",
				organizationId,
				record: expect.objectContaining({
					id: recordId,
					actor: { id: "user-example", kind: "user", organizationId },
				}),
			}),
			{ contentType: "json" },
		),
	);
	expect(acknowledged).toBe(false);
	accepted.resolve();
	const response = await receipt;
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		json: { id: recordId, sequence: 0 },
	});
});

describe("apps/api service-binding trust boundary", () => {
	it("permits cache invalidation only through InternalEntrypoint", async () => {
		const request = () =>
			new Request("https://api.test/__internal/identity-cache/invalidate", {
				method: "POST",
				headers: { "X-Service-Binding": "true" },
			});
		const before = h.identityInvalidations;
		expect((await worker.fetch(request(), env, ctx)).status).toBe(418);
		expect(h.identityInvalidations).toBe(before);
		expect(
			(await new InternalEntrypoint(ctx, env).fetch(request())).status,
		).toBe(204);
		expect(h.identityInvalidations).toBe(before + 1);
	});
	it("keeps repository candidate access checks behind InternalEntrypoint", async () => {
		const request = () =>
			new Request("https://api.test/__internal/repository-candidate-access", {
				method: "POST",
				headers: { "X-Service-Binding": "true" },
				body: "{}",
			});
		const before = h.candidateAccessChecks;
		expect((await worker.fetch(request(), env, ctx)).status).toBe(418);
		expect(h.candidateAccessChecks).toBe(before);
		expect(
			(await new InternalEntrypoint(ctx, env).fetch(request())).status,
		).toBe(200);
		expect(h.candidateAccessChecks).toBe(before + 1);
	});
	it("accepts verified workspace identities only through the internal entrypoint", async () => {
		const request = () =>
			new Request("https://api.test/__internal/workspace-session-access", {
				method: "POST",
				headers: { "X-Service-Binding": "true" },
				body: JSON.stringify({
					workspaceId: "workspace-1",
					userIds: ["forged-user"],
				}),
			});
		const before = h.accessChecks;
		expect((await worker.fetch(request(), env, ctx)).status).toBe(418);
		expect(h.accessChecks).toBe(before);
		expect(
			(await new InternalEntrypoint(ctx, env).fetch(request())).status,
		).toBe(200);
		expect(h.accessChecks).toBe(before + 1);
	});
	const spoofed = () =>
		new Request("https://api.tedix.dev/rpc/apps/list", {
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": "org-forged",
				"X-Tedix-Tedi-Scopes": "platform:admin",
			},
		});

	it("strips a spoofed service-binding marker on public ingress", async () => {
		const res = await worker.fetch(spoofed(), env, ctx);
		expect(res.headers.get("X-Seen-Service-Binding")).toBe("absent");
	});

	it("keeps the marker on the service-binding-only entrypoint", async () => {
		const internal = new InternalEntrypoint(ctx, env);
		const res = await internal.fetch(spoofed());
		expect(res.headers.get("X-Seen-Service-Binding")).toBe("true");
	});
});

it("derives MCP authority from the configured entrypoint, never headers", async () => {
	const request = () =>
		new Request("https://api.test/rpc/tedis/get", {
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": "system",
				"X-Tedix-Service-Principal": "mcp-edge",
			},
		});
	const publicResult = await worker.fetch(request(), env, ctx);
	expect(publicResult.headers.get("X-Seen-Principal")).toBe("absent");
	const internalResult = await new InternalEntrypoint(ctx, env).fetch(
		request(),
	);
	expect(internalResult.headers.get("X-Seen-Principal")).toBe("absent");
	const mcpResult = await new McpEntrypoint(ctx, env).fetch(request());
	expect(mcpResult.headers.get("X-Seen-Principal")).toBe("mcp-edge");
});

it("keeps the app surface read on the lean path only for the MCP binding", async () => {
	const request = () =>
		new Request("https://api.test/rpc/apps/getBySlugWithTools", {
			method: "POST",
			headers: { "X-Service-Binding": "true" },
		});
	const before = h.evaluations;
	const response = await new McpEntrypoint(ctx, env).fetch(request());
	expect(await response.text()).toBe("app discovery handler");
	expect(h.evaluations).toBe(before);
	expect(await (await worker.fetch(request(), env, ctx)).text()).toBe(
		"from worker-app",
	);
});

describe("version-bound public API release manifest", () => {
	const release = {
		GIT_SHA: "a".repeat(40),
		RELEASE_REPOSITORY: "fictional/product",
		SHIP_RUN_ID: "12345",
	};
	it("reports only deployed version metadata without evaluating the app", async () => {
		vi.resetModules();
		const { default: freshWorker } = await import("./index");
		const before = h.evaluations;
		const response = await freshWorker.fetch(
			new Request(
				"https://api.example.test/release-manifest.json?commitSha=caller",
				{ headers: { "X-Ship-Run-Id": "999" } },
			),
			release as unknown as CloudflareEnv,
			ctx,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toEqual({
			repository: "fictional/product",
			commitSha: "a".repeat(40),
			surface: "api",
			deploymentRunId: 12345,
		});
		expect(h.evaluations).toBe(before);
	});
	it("refuses missing metadata and non-GET without loading the app", async () => {
		const before = h.evaluations;
		for (const request of [
			new Request("https://api.example.test/release-manifest.json"),
			new Request("https://api.example.test/release-manifest.json", {
				method: "POST",
			}),
		]) {
			const response = await worker.fetch(request, env, ctx);
			expect(response.status).toBe(request.method === "GET" ? 503 : 405);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		}
		expect(h.evaluations).toBe(before);
	});
});

describe("Postgres schema readiness", () => {
	it.each([McpEntrypoint, InternalEntrypoint])(
		"closes the %p session auth scope when tracked work settles",
		async (Entrypoint) => {
			const env = {
				CORE_STORE: "postgres",
				CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
			} as CloudflareEnv;
			const pending: Promise<unknown>[] = [];
			const ctx = {
				waitUntil: (promise: Promise<unknown>) => pending.push(promise),
			} as ExecutionContext;
			const entrypoint = new Entrypoint(ctx, env);
			await entrypoint.fetch(new Request("https://api/health"));
			await Promise.all(pending.splice(0));
			const work = Promise.withResolvers<void>();
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			h.appBackground = work.promise;
			try {
				const response = await entrypoint.fetch(
					new Request(
						"https://api/rpc/externalAgentIdentity/resolveSessionAuth",
						{
							method: "POST",
						},
					),
				);
				expect(await response.text()).toBe(
					Entrypoint === McpEntrypoint
						? "session auth handler"
						: "from worker-app",
				);
				expect(pending).toHaveLength(2);
				let closed = false;
				const cleanup = pending.at(-1)!.then(() => (closed = true));
				await vi.advanceTimersByTimeAsync(0);
				expect(closed).toBe(false);
				work.resolve();
				await vi.advanceTimersByTimeAsync(0);
				expect(closed).toBe(true);
				await cleanup;
			} finally {
				work.resolve();
				h.appBackground = undefined;
				vi.useRealTimers();
			}
		},
	);

	async function freshPostgresWorker() {
		vi.resetModules();
		h.readAppliedPostgresMigrations.mockClear();
		const { default: worker, McpEntrypoint } = await import("./index");
		const env = {
			CORE_STORE: "postgres",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
			TEDIX_FLEET_AUTHORITY_MODE: "disabled",
		} as unknown as CloudflareEnv;
		const background: Promise<unknown>[] = [];
		const ctx = {
			waitUntil: (promise: Promise<unknown>) => background.push(promise),
		} as ExecutionContext;
		return {
			gateway: new McpEntrypoint(ctx, env),
			fetch: (path: string, method = "GET") =>
				worker.fetch(
					new Request(`https://api.tedix.dev${path}`, { method }),
					env,
					ctx,
				),
			background,
		};
	}

	it("closes a heartbeat's store as soon as its tracked work settles", async () => {
		const { fetch, background } = await freshPostgresWorker();
		const work = Promise.withResolvers<void>();
		vi.useFakeTimers();
		h.appBackground = work.promise;
		try {
			await fetch("/rpc/workItems/heartbeatAttempt", "POST");
			let closed = false;
			const cleanup = background.at(-1)!.then(() => (closed = true));
			await vi.advanceTimersByTimeAsync(0);
			expect(closed).toBe(false);

			work.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(closed).toBe(true);
			await cleanup;
		} finally {
			work.resolve();
			h.appBackground = undefined;
			vi.useRealTimers();
		}
	});

	it("shares the cold check with concurrent health probes and warm requests", async () => {
		const { fetch, background } = await freshPostgresWorker();
		const ledger = Promise.withResolvers<string[]>();
		h.readAppliedPostgresMigrations.mockReturnValueOnce(ledger.promise);
		const before = h.evaluations;
		const probes = [fetch("/health"), fetch("/health")];
		ledger.resolve([...REQUIRED_CORE_MIGRATIONS, "20990101000000_future"]);
		for (const res of await Promise.all(probes)) {
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				status: "ok",
				requiredMigration: REQUIRED_CORE_MIGRATIONS.at(-1),
			});
		}
		expect(h.evaluations).toBe(before);
		expect((await fetch("/rpc/workItems/get")).status).toBe(418);
		expect((await fetch("/rpc/workItems/get")).status).toBe(418);
		expect(h.readAppliedPostgresMigrations).toHaveBeenCalledTimes(1);
		await Promise.all(background);
	});

	it.each([true, false])(
		"loads the grant app while checking schema but dispatches only after a current ledger (current=%s)",
		async (current) => {
			const ledger = Promise.withResolvers<string[]>();
			const loaded = Promise.withResolvers<void>();
			const handleGrant = vi.fn(() => new Response("grant handler"));
			vi.doMock("./http/mcp-grant-app", () => {
				loaded.resolve();
				return { default: { fetch: handleGrant } };
			});
			const match = vi.fn(() => new Promise<Response>(() => {}));
			vi.stubGlobal("caches", { default: { match, put: async () => {} } });
			try {
				const { gateway, background } = await freshPostgresWorker();
				h.readAppliedPostgresMigrations.mockReturnValueOnce(ledger.promise);
				const pending = gateway.fetch(
					new Request("https://api/rpc/organizations/verifyMultiOrgMcpGrant", {
						method: "POST",
					}),
				);
				await loaded.promise;
				expect(handleGrant).not.toHaveBeenCalled();
				ledger.resolve(current ? [...REQUIRED_CORE_MIGRATIONS] : []);
				const response = await pending;
				expect(match).toHaveBeenCalledOnce();
				expect(h.readAppliedPostgresMigrations).toHaveBeenCalledOnce();
				if (current) {
					expect(await response.text()).toBe("grant handler");
					expect(handleGrant).toHaveBeenCalledOnce();
				} else {
					expect(handleGrant).not.toHaveBeenCalled();
					expect(response.status).toBe(503);
					expect(await response.json()).toMatchObject({
						error: "schema_behind",
					});
				}
				await Promise.all(background);
			} finally {
				vi.doUnmock("./http/mcp-grant-app");
				vi.unstubAllGlobals();
			}
		},
	);

	it("lets new isolates skip the ledger read only after a passing check", async () => {
		const stored = new Map<string, Response>();
		vi.stubGlobal("caches", {
			default: {
				match: async (key: Request) => stored.get(key.url)?.clone(),
				put: async (key: Request, value: Response) => {
					stored.set(key.url, value);
				},
			},
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const missing = REQUIRED_CORE_MIGRATIONS.at(-1)!;
			h.readAppliedPostgresMigrations.mockResolvedValue(
				REQUIRED_CORE_MIGRATIONS.filter((name) => name !== missing),
			);
			for (let isolate = 0; isolate < 2; isolate++) {
				const behind = await freshPostgresWorker();
				expect((await behind.fetch("/rpc/workItems/get")).status).toBe(503);
				expect(h.readAppliedPostgresMigrations).toHaveBeenCalledTimes(1);
				await Promise.all(behind.background);
			}
			expect(stored.size).toBe(0);

			h.readAppliedPostgresMigrations.mockResolvedValue([
				...REQUIRED_CORE_MIGRATIONS,
			]);
			const first = await freshPostgresWorker();
			expect((await first.fetch("/rpc/workItems/get")).status).toBe(418);
			await Promise.all(first.background);
			expect(h.readAppliedPostgresMigrations).toHaveBeenCalledTimes(1);

			const next = await freshPostgresWorker();
			expect((await next.fetch("/rpc/workItems/get")).status).toBe(418);
			expect(h.readAppliedPostgresMigrations).not.toHaveBeenCalled();
			await Promise.all(next.background);
		} finally {
			h.readAppliedPostgresMigrations.mockImplementation(async () => [
				...REQUIRED_CORE_MIGRATIONS,
			]);
			error.mockRestore();
			vi.unstubAllGlobals();
		}
	});

	it("refuses a request and reports an earlier ledger gap on health", async () => {
		const { fetch, background } = await freshPostgresWorker();
		const missing = REQUIRED_CORE_MIGRATIONS.at(-2)!;
		h.readAppliedPostgresMigrations.mockResolvedValueOnce(
			REQUIRED_CORE_MIGRATIONS.filter((name) => name !== missing),
		);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const request = await fetch("/rpc/workItems/get");
			const health = await fetch("/health");
			const issue = {
				error: "schema_behind",
				migration: missing,
				message: `schema_behind: ${missing}`,
			};
			expect(request.status).toBe(503);
			expect(await request.json()).toEqual(issue);
			expect(health.status).toBe(503);
			expect(await health.json()).toMatchObject({ status: "error", ...issue });
			expect(error).toHaveBeenCalledWith({
				event: "schema_behind",
				migration: missing,
				message: issue.message,
			});
			expect(h.readAppliedPostgresMigrations).toHaveBeenCalledTimes(1);
			await Promise.all(background);
		} finally {
			error.mockRestore();
		}
	});
});
