import { describe, expect, it, vi } from "vite-plus/test";

// Same pattern as the workflow tests: `cloudflare:*` has no Node resolution.
vi.mock("cloudflare:workers", () => ({
	DurableObject: class {},
	WorkflowEntrypoint: class {},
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
 * `src/index.ts` imports it only inside `loadApp()` — so this counter is a
 * direct measurement of whether a request paid for the app module graph.
 *
 * The health probe should never pay that cost, even when it checks Postgres.
 */
const h = vi.hoisted(() => ({
	evaluations: 0,
	accessChecks: 0,
	candidateAccessChecks: 0,
	identityInvalidations: 0,
	connectionRead: vi.fn(),
	connectionDecision: vi.fn(),
	readAppliedPostgresMigrations: vi.fn(async () => [
		...REQUIRED_CORE_MIGRATIONS,
	]),
}));

vi.mock("@tedix/db/queries/migration-inspection", () => ({
	readAppliedPostgresMigrations: h.readAppliedPostgresMigrations,
}));

vi.mock("./services/workspace-connection-read", () => ({
	readLinkedWorkspaceAccount: h.connectionRead,
	decideLinkedWorkspaceAccountApproval: h.connectionDecision,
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
			fetch: (request: Request) =>
				new Response("from worker-app", {
					status: 418,
					headers: {
						"X-Seen-Principal":
							getServiceBindingPrincipal(
								correlatedServiceRequest(request).request,
							) ?? "absent",
						"X-Seen-Service-Binding":
							request.headers.get("X-Service-Binding") ?? "absent",
					},
				}),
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

import worker, {
	InternalEntrypoint,
	McpEntrypoint,
	WorkspaceConnectionsEntrypoint,
} from "./index";
import { REQUIRED_CORE_MIGRATIONS } from "./core-schema-migrations.generated";

const env = {} as CloudflareEnv;
const ctx = {} as ExecutionContext;
const call = (url: string, init?: RequestInit) =>
	worker.fetch(new Request(url, init), env, ctx);

describe("apps/api entrypoint liveness short-circuit", () => {
	it("answers GET /health without evaluating worker-app", async () => {
		const before = h.evaluations;
		const res = await call("https://api.tedix.dev/health");
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).toMatchObject({ status: "ok", service: "api" });
		expect(typeof body.timestamp).toBe("string");
		// The release signal: the only unauthenticated answer to "is my commit
		// live". An empty env must degrade to "unknown" rather than omit the
		// field — a missing key reads as an old deploy that predates it, which
		// is exactly the wrong conclusion.
		expect(body.deployedSha).toBe("unknown");
		// Delta, not absolute: the module registry caches the factory and
		// loadApp() memoises, so a later test hitting the app increments this
		// exactly once. What matters is that THIS call added nothing.
		expect(h.evaluations).toBe(before);
	});

	it("reports the deploy-time release SHA on /health", async () => {
		const res = await worker.fetch(
			new Request("https://api.tedix.dev/health"),
			{
				GIT_SHA: "3cea01c4b3e07a325f08c9ccd6ca06fc5cb1b95a",
			} as unknown as CloudflareEnv,
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.deployedSha).toBe("3cea01c4b3e07a325f08c9ccd6ca06fc5cb1b95a");
	});

	it("does NOT short-circuit /health/skill-runtime", async () => {
		// The deploy lane compares this route against the runtime's own health
		// endpoint to catch a stale service binding, so it must reach the app.
		const res = await call("https://api.tedix.dev/health/skill-runtime");
		expect(res.status).toBe(418);
	});

	it("does not short-circuit a non-GET /health", async () => {
		const res = await call("https://api.tedix.dev/health", { method: "POST" });
		expect(res.status).toBe(418);
	});

	it("does not short-circuit ordinary routes", async () => {
		const res = await call("https://api.tedix.dev/rpc/apps/list");
		expect(res.status).toBe(418);
	});

	it("ignores query strings and matches the path exactly", async () => {
		const before = h.evaluations;
		const res = await call("https://api.tedix.dev/health?verbose=1");
		expect(res.status).toBe(200);
		expect(h.evaluations).toBe(before);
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
	it("reports an older version's own Ship identity after rollback", async () => {
		for (const [sha, run] of [
			["a".repeat(40), "12345"],
			["b".repeat(40), "23456"],
			["a".repeat(40), "12345"],
		]) {
			const response = await worker.fetch(
				new Request("https://api.example.test/release-manifest.json"),
				{
					...release,
					GIT_SHA: sha,
					SHIP_RUN_ID: run,
				} as unknown as CloudflareEnv,
				ctx,
			);
			expect(await response.json()).toMatchObject({
				commitSha: sha,
				deploymentRunId: Number(run),
			});
		}
	});
});

describe("WorkspaceConnectionsEntrypoint", () => {
	it("exports dedicated RPC methods without loading the HTTP application", async () => {
		const before = h.evaluations;
		const input = {
			organizationId: "org-1",
			workspaceId: "workspace-1",
			resourceId: "resource-1",
			toolName: "list_events",
			args: {},
			conversationId: "conversation-1",
			actor: { kind: "schedule" as const },
		};
		h.connectionRead.mockResolvedValueOnce({
			status: "refused",
			message: "The linked resource was not found in this workspace.",
		});
		expect(
			await new WorkspaceConnectionsEntrypoint(ctx, env).readLinkedAccount(
				input,
			),
		).toMatchObject({ status: "refused" });
		expect(h.connectionRead).toHaveBeenCalledWith(env, input);
		const decision = {
			organizationId: input.organizationId,
			workspaceId: input.workspaceId,
			conversationId: input.conversationId,
			approvalRequestId: crypto.randomUUID(),
			by: "user-1",
			decision: "approve" as const,
		};
		h.connectionDecision.mockResolvedValueOnce({ status: "approved" });
		await expect(
			new WorkspaceConnectionsEntrypoint(ctx, env).decideLinkedAccountApproval(
				decision,
			),
		).resolves.toEqual({ status: "approved" });
		expect(h.connectionDecision).toHaveBeenCalledWith(env, decision);
		expect(h.evaluations).toBe(before);
	});
});

describe("attention Postgres canary", () => {
	it.each([
		[undefined, "/rpc/attention/listDeckCards", 1],
		["1", "/rpc/attention/listDeckCards", 3],
		["1", "/rpc/workItems/get", 1],
		["1", "/rpc/attentionOther/listDeckCards", 1],
	] as const)(
		"with flag %s on %s uses pool limit %i",
		async (flag, path, size) => {
			let now = 0;
			const clock = vi
				.spyOn(Date, "now")
				.mockImplementation(() => (now += 2_000));
			const info = vi.spyOn(console, "info").mockImplementation(() => {});
			const background: Promise<unknown>[] = [];
			try {
				await worker.fetch(
					new Request(`https://api.tedix.dev${path}`, { method: "POST" }),
					{
						CORE_STORE: "postgres",
						CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
						CORE_ATTENTION_POOL_CANARY: flag,
					} as CloudflareEnv,
					{
						waitUntil: (promise: Promise<unknown>) => background.push(promise),
					} as ExecutionContext,
				);
				expect(info).toHaveBeenCalledWith(
					expect.objectContaining({
						event: "core_store_scope",
						label: `POST ${path}`,
						poolSize: size,
					}),
				);
				await Promise.all(background);
			} finally {
				clock.mockRestore();
				info.mockRestore();
			}
		},
	);
});

describe("Work change relay", () => {
	it.each([InternalEntrypoint, WorkspaceConnectionsEntrypoint])(
		"routes a committed write from %s to the Work Item signal",
		async (Entrypoint) => {
			const announceWorkChange = vi.fn(async () => {});
			const getByName = vi.fn(() => ({ announceWorkChange }));
			const background: Promise<unknown>[] = [];
			const waitUntil = (promise: Promise<unknown>) => {
				background.push(promise);
			};
			const binding = new Entrypoint(
				{ waitUntil } as ExecutionContext,
				{ MACHINE_CONNECTIONS: { getByName } } as unknown as CloudflareEnv,
			);
			const { relayCoreChanges } =
				await import("@tedix/db/core-store/work-change");
			relayCoreChanges(
				binding,
				[{ orgId: "org-1", workItemId: "item-1" }],
				waitUntil,
			);
			await Promise.all(background);
			// The organization's Supervisor app hears every Work change too.
			expect(getByName.mock.calls).toEqual([
				["work-change:org-1:item-1"],
				["supervisor-change:org-1"],
			]);
			expect(announceWorkChange).toHaveBeenCalledTimes(2);
		},
	);
});

describe("Postgres schema readiness", () => {
	async function freshPostgresWorker() {
		vi.resetModules();
		h.readAppliedPostgresMigrations.mockClear();
		const { default: worker } = await import("./index");
		const env = {
			CORE_STORE: "postgres",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
		} as CloudflareEnv;
		const background: Promise<unknown>[] = [];
		const ctx = {
			waitUntil: (promise: Promise<unknown>) => background.push(promise),
		} as ExecutionContext;
		return {
			fetch: (path: string) =>
				worker.fetch(new Request(`https://api.tedix.dev${path}`), env, ctx),
			background,
		};
	}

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
