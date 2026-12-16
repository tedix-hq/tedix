import { createRouterClient } from "@orpc/server";
import { EMPTY_RUNNER_AWAKE_MASK } from "@tedix/api-contract/schemas/runner-throughput";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { createDbClient } from "@tedix/db/client";
import * as workEvents from "@tedix/db/queries/work-items/events";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { announceCoreChanges } from "../../services/work-change-signal";
import { installCoreChangeSink } from "@tedix/db/core-store/work-change";
import {
	decryptSecret,
	encryptSecret,
} from "@tedix/db/utils/secrets-encryption";

const runnerPolicy = vi.hoisted(() => ({
	listRunnerPolicyRevisions: vi.fn(),
	appendRunnerPolicyRevision: vi.fn(),
	getOrganizationProviders: vi.fn(),
}));
const membership = vi.hoisted(() => ({
	getRequestOrganizationMembership: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", () => runnerPolicy);
// Unrestricted residency: gateway tests are admitted.
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: vi.fn(async () => null),
	listResidencyProviders: vi.fn(async () => []),
}));
vi.mock("../org-membership", () => membership);
const gatewayMocks = vi.hoisted(() => ({
	getOrgSecret: vi.fn(),
	listOrgSecrets: vi.fn(),
	getOrganizationById: vi.fn(),
	verifiedExternalAgent: vi.fn(),
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: gatewayMocks.getOrgSecret,
	listOrgSecrets: gatewayMocks.listOrgSecrets,
}));
vi.mock("@tedix/db/queries/organizations", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/organizations")>()),
	getOrganizationById: gatewayMocks.getOrganizationById,
}));
vi.mock("./work-items-principal", async (importOriginal) => ({
	...(await importOriginal<typeof import("./work-items-principal")>()),
	verifiedExternalAgent: gatewayMocks.verifiedExternalAgent,
}));

const mocks = vi.hoisted(() => ({
	listDispatcherHealthReports: vi.fn(),
	getDispatcherHealthSettings: vi.fn(),
	listDispatcherWorkReferences: vi.fn(),
	upsertDispatcherHealthReport: vi.fn(),
}));

vi.mock("@tedix/db/queries/work-items/dispatcher-health", () => mocks);

import { dispatcherHealthContractRouter } from "./dispatcher-health";

const NOW = "2026-10-30T10:10:00.000Z";
const row = {
	orgId: "org-1",
	reporterId: "mac-studio",
	executor: "codex",
	lane: "primary",
	running: false,
	observedAt: "2026-10-30T10:04:59.000Z",
	reportedAt: "2026-10-30T10:04:59.000Z",
	lastAdmissionAt: null,
	topReason: "session label clash",
	topReasonCount: 3,
};

function context(organizationId?: string): BaseContext {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId,
		url: new URL("https://api.tedix.test/rpc/dispatcherHealth"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: ["tedis:read", "tedis:update"],
			roles: [],
			sub: "user-1",
		},
	} as BaseContext;
}

beforeEach(() => {
	runnerPolicy.listRunnerPolicyRevisions.mockReset().mockResolvedValue([]);
	mocks.getDispatcherHealthSettings
		.mockReset()
		.mockResolvedValue({ reportStaleAfterSeconds: 300 });
	vi.useFakeTimers();
	vi.setSystemTime(new Date(NOW));
	mocks.listDispatcherHealthReports.mockReset().mockResolvedValue([row]);
	mocks.listDispatcherWorkReferences.mockReset().mockResolvedValue([]);
	mocks.upsertDispatcherHealthReport
		.mockReset()
		.mockImplementation(async (_db: unknown, value: typeof row) => value);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("dispatcher health router", () => {
	it("lists all Anthropic pages using only the owner's saved provider key", async () => {
		const org = "org-1";
		const providerId = "key/anthropic";
		const secretRef = "ANTHROPIC_KEY";
		const secret = "fictional-test-key";
		const masterKey = btoa("s".repeat(32));
		const base = context(org);
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: {
				...base,
				env: { ...base.env, SECRETS_MASTER_KEY: masterKey },
				user: { ...base.user!, permissions: ["settings:manage"] },
			},
		});
		runnerPolicy.getOrganizationProviders.mockResolvedValue({
			[providerId]: { apiKey: { vendor: "anthropic", secretRef } },
		});
		gatewayMocks.getOrgSecret.mockReset().mockResolvedValue({
			encryptedValue: await encryptSecret(masterKey, org, secret),
		});
		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "admin",
		});
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(
				Response.json({
					data: [{ id: "claude-known" }],
					has_more: true,
					last_id: "claude-known",
				}),
			)
			.mockResolvedValueOnce(
				Response.json({
					data: [{ id: "claude-new" }],
					has_more: false,
				}),
			);
		vi.stubGlobal("fetch", fetch);
		try {
			await expect(
				client.listProviderKeyModels({ providerId }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(gatewayMocks.getOrgSecret).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();

			membership.getRequestOrganizationMembership.mockResolvedValue({
				status: "active",
				role: "owner",
				userId: "owner-id",
			});
			await expect(
				client.listProviderKeyModels({ providerId }),
			).resolves.toEqual({ models: ["claude-known", "claude-new"] });
			expect(gatewayMocks.getOrgSecret).toHaveBeenCalledExactlyOnceWith(
				base.db,
				org,
				secretRef,
			);
			const requests = fetch.mock.calls.map(
				([url, init]) => new Request(url, init),
			);
			expect(requests.map((request) => request.url)).toEqual([
				"https://api.anthropic.com/v1/models?limit=100",
				"https://api.anthropic.com/v1/models?limit=100&after_id=claude-known",
			]);
			for (const request of requests) {
				expect(request.method).toBe("GET");
				expect(request.redirect).toBe("manual");
				expect(request.headers.get("x-api-key")).toBe(secret);
			}
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it.each([
		{
			missing: "key",
			hasKey: false,
			message:
				"The gateway key is missing. In Settings > Providers, choose Replace key for this gateway.",
		},
		{
			missing: "header",
			hasKey: true,
			message:
				"The X-Gateway-Token header is missing. In Settings > Providers, choose Replace key for this gateway and enter the X-Gateway-Token header again.",
		},
	])(
		"shows how to replace a missing gateway $missing",
		async ({ hasKey, message }) => {
			const org = "org-1";
			const masterKey = btoa("s".repeat(32));
			const base = context(org);
			const client = createRouterClient(dispatcherHealthContractRouter, {
				context: {
					...base,
					env: { ...base.env, SECRETS_MASTER_KEY: masterKey },
					user: { ...base.user!, permissions: ["settings:manage"] },
				},
			});
			membership.getRequestOrganizationMembership.mockResolvedValue({
				status: "active",
				role: "owner",
				userId: "owner-id",
			});
			gatewayMocks.getOrgSecret
				.mockReset()
				.mockImplementation(async (_db, _org, ref) =>
					hasKey && ref === "GATEWAY_KEY"
						? {
								encryptedValue: await encryptSecret(masterKey, org, "test-key"),
							}
						: null,
				);

			await expect(
				client.testRunnerGateway({
					gateway: {
						type: "openai-compatible",
						baseUrl: "https://gateway.example.com/v1",
						keySecretRef: "GATEWAY_KEY",
						headerSecretRefs: { "X-Gateway-Token": "GATEWAY_HEADER" },
					},
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND", message });
		},
	);

	it.each([
		{
			providerId: "gateway/cloudflare-test",
			gateway: {
				type: "cloudflare-ai-gateway",
				accountId: "test-account",
				gatewayId: "test-gateway",
				tokenSecretRef: "TEST_TOKEN",
			},
		},
		{
			providerId: "gateway/compat-test",
			gateway: {
				type: "openai-compatible",
				baseUrl:
					"https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat",
				keySecretRef: "TEST_TOKEN",
			},
		},
	])(
		"probes the granted $providerId fixture as a verified agent",
		async ({ providerId, gateway }) => {
			const org = "org-1";
			const principal = "07f78897-a260-4c54-aa24-c2aee68f0047";
			const model = "workers-ai/model";
			const fixture = {
				kind: "gateway",
				enabled: true,
				gateway,
				models: { [model]: {} },
			};
			const masterKey = btoa("s".repeat(32));
			const apiKey = "fixture-test-key";
			const base = context(org);
			const client = createRouterClient(dispatcherHealthContractRouter, {
				context: {
					...base,
					env: { ...base.env, SECRETS_MASTER_KEY: masterKey },
				},
			});
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockResolvedValueOnce(new Response(null, { status: 404 }))
				.mockResolvedValueOnce(new Response(null, { status: 200 }));
			vi.stubGlobal("fetch", fetch);
			try {
				gatewayMocks.getOrgSecret.mockReset().mockResolvedValue({
					encryptedValue: await encryptSecret(masterKey, org, apiKey),
				});
				gatewayMocks.verifiedExternalAgent.mockResolvedValue({
					executor: { id: principal },
				});
				gatewayMocks.getOrganizationById.mockResolvedValue({
					metadata: {
						gatewayVerification: {
							principalId: principal,
							fixtures: { [providerId]: model },
						},
					},
				});
				runnerPolicy.getOrganizationProviders.mockResolvedValue({
					[providerId]: fixture,
					"gateway/other-test": fixture,
				});
				await expect(
					client.verifySavedGateway({ providerId: "gateway/other-test" }),
				).rejects.toMatchObject({ code: "FORBIDDEN" });
				await expect(
					client.verifySavedGateway({
						providerId,
						baseUrl: "https://other.example",
					} as never),
				).rejects.toMatchObject({ code: "BAD_REQUEST" });
				gatewayMocks.verifiedExternalAgent.mockResolvedValueOnce({
					executor: { id: principal },
					ownerBound: true,
				});
				await expect(
					client.verifySavedGateway({ providerId }),
				).rejects.toMatchObject({ code: "FORBIDDEN" });
				expect(gatewayMocks.getOrgSecret).not.toHaveBeenCalled();
				expect(fetch).not.toHaveBeenCalled();

				await expect(
					client.verifySavedGateway({ providerId }),
				).resolves.toEqual({
					status: "ok",
					modelRef: `${providerId}/${model}`,
					listedModelCount: 0,
					ok: true,
					latencyMs: 0,
				});
				expect(gatewayMocks.getOrgSecret).toHaveBeenCalledExactlyOnceWith(
					base.db,
					org,
					"TEST_TOKEN",
				);
				expect(fetch).toHaveBeenCalledTimes(2);
				const [url, options] = fetch.mock.calls[1]!;
				expect(url).toBe(
					"https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat/chat/completions",
				);
				expect(new Headers(options?.headers).get("cf-aig-authorization")).toBe(
					`Bearer ${apiKey}`,
				);
				expect(JSON.parse(String(options?.body)).model).toBe(model);
			} finally {
				vi.unstubAllGlobals();
			}
		},
	);

	it("pushes a saved lane report and committed Work changes only to the same organization", async () => {
		const subscribers = new Map<string, EventTarget>();
		const close = vi.fn();
		const getByName = vi.fn((name: string) => ({
			fetch: async () => {
				const socket = Object.assign(new EventTarget(), {
					accept() {},
					close() {
						subscribers.delete(name);
						close(name);
					},
				});
				subscribers.set(name, socket);
				return { status: 101, webSocket: socket };
			},
			announceWorkChange: async () => {
				subscribers.get(name)?.dispatchEvent(new Event("message"));
			},
		}));
		const env = {
			ENVIRONMENT: "test",
			MACHINE_CONNECTIONS: { getByName },
		} as unknown as CloudflareEnv;
		const client = (org: string) =>
			createRouterClient(dispatcherHealthContractRouter, {
				context: { ...context(org), env },
			});
		const stop = new AbortController();
		const primary = await client("org-1").watchSupervisor(undefined, {
			signal: stop.signal,
		});
		const other = await client("org-2").watchSupervisor();
		installCoreChangeSink((changes) =>
			announceCoreChanges(env, changes, () => {}),
		);
		try {
			expect((await primary.next()).value).toBe("connected");
			expect((await other.next()).value).toBe("connected");
			const otherNext = other.next().then((result) => result.value);
			await client("org-1").report({
				reporterId: row.reporterId,
				executor: row.executor,
				lane: row.lane,
				running: true,
				observedAt: NOW,
				lastAdmissionAt: null,
				topReason: null,
			});
			expect((await primary.next()).value).toBe("changed");
			announceCoreChanges(
				env,
				[{ orgId: "org-1", workItemId: "work-1" }],
				() => {},
			);
			expect((await primary.next()).value).toBe("changed");
			await vi.advanceTimersByTimeAsync(25_000);
			expect(await otherNext).toBe("heartbeat");
		} finally {
			installCoreChangeSink();
			stop.abort();
			await primary.return?.();
			await other.return?.();
		}
		expect(close).toHaveBeenCalledWith("supervisor-change:org-1");
		expect(close).toHaveBeenCalledWith("supervisor-change:org-2");
	});
	it("lists recent machine hours with deduplicated writes and unioned awake time within the caller's organization", async () => {
		const db = createDbClient(
			createD1Facade(createMigratedSqlite({ foreignKeys: false })),
		);
		const client = (org: string) =>
			createRouterClient(dispatcherHealthContractRouter, {
				context: { ...context(org), db },
			});
		const runner = client("org-1");
		const anotherOrg = client("org-2");
		const tedi = createRouterClient(dispatcherHealthContractRouter, {
			context: {
				...context("org-1"),
				db,
				user: undefined,
				organizationId: "org-1",
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": "org-1",
					"X-Tedix-Tedi-Id": "00000000-0000-4000-8000-000000000003",
					"X-Tedix-Tedi-Scopes": "mcp:work.read",
				}),
			},
		});
		const hour = Date.parse("2026-10-30T10:00:00Z");
		const snapshot = {
			hour,
			revision: 1,
			awakeMask: "3".padStart(EMPTY_RUNNER_AWAKE_MASK.length, "0"),
			events: { admitted: 1 },
			outcomes: {},
			workTypes: { check: 1 },
			skipReasons: {},
			deferralReasons: {},
			routes: { "hard/provider": 1 },
		};
		const first = {
			machineName: "Example Mac",
			sourceId: "00000000-0000-4000-8000-000000000001",
			hours: [snapshot],
		};
		await runner.reportRunnerThroughput(first);
		await runner.reportRunnerThroughput({
			...first,
			hours: [{ ...snapshot, revision: 2, events: { admitted: 2 } }],
		});
		await runner.reportRunnerThroughput(first);
		await runner.reportRunnerThroughput({
			...first,
			sourceId: "00000000-0000-4000-8000-000000000002",
			hours: [
				{
					...snapshot,
					awakeMask: "6".padStart(EMPTY_RUNNER_AWAKE_MASK.length, "0"),
				},
			],
		});
		await runner.reportRunnerThroughput({
			...first,
			machineName: "Other Mac",
		});
		await runner.reportRunnerThroughput({
			...first,
			hours: [{ ...snapshot, hour: hour - 3_600_000 }],
		});
		const input = { machineName: first.machineName, hours: 1 };
		await expect(anotherOrg.listRunnerThroughput(input)).resolves.toMatchObject(
			{ hours: [] },
		);
		await expect(tedi.listRunnerThroughput(input)).resolves.toMatchObject({
			machineName: first.machineName,
			routePicks: { decisions: 0, firstInMenu: 0, routes: [] },
			hours: [
				{
					hourStartedAt: "2026-10-30T10:00:00.000Z",
					awakeSeconds: 30,
					events: { admitted: 3 },
					workTypes: { check: 2 },
					routes: { "hard/provider": 2 },
				},
			],
		});
		const empty = { events: {}, reasons: {} };
		await runner.reportRunnerThroughput({
			...first,
			sourceId: "00000000-0000-4000-8000-000000000004",
			hours: [
				{
					...snapshot,
					events: {},
					workTypes: {},
					routes: {},
					minutes: {
						"2": { events: { routed: 1, admitted: 1 }, reasons: {} },
						"8": {
							events: { "run-failed": 2 },
							reasons: { "run-failed: cost limit": 2 },
							worktreeLockWaitMs: 120_000,
						},
					},
				},
				{
					...snapshot,
					hour: hour - 3_600_000,
					events: {},
					workTypes: {},
					routes: {},
					minutes: {
						"10": { events: { settled: 4 }, reasons: {} },
						"50": {
							...empty,
							events: { settled: 1 },
							worktreeLockWaitMs: 1_775_000,
						},
					},
				},
			],
		});
		const windowed = await tedi.listRunnerThroughput({
			...input,
			windowMinutes: 30,
		});
		expect(windowed.window).toEqual({
			minutes: 30,
			since: "2026-10-30T09:40:00.000Z",
			until: NOW,
			events: { routed: 1, admitted: 1, settled: 1, "run-failed": 2 },
			topReasons: [{ reason: "run-failed: cost limit", count: 2 }],
			maxWorktreeLockWaitSeconds: 1775,
			maxSourceLockWaitSeconds: 0,
		});
		expect(windowed.hours.map((row) => row.hourStartedAt)).toEqual([
			"2026-10-30T10:00:00.000Z",
		]);
	});

	it("inherits the platform policy until the authenticated owner saves revision one", async () => {
		const base = context("org-1");
		const ownerContext = {
			...base,
			env: { ...base.env, CORE_STORE: "postgres" },
			user: { ...base.user!, permissions: ["settings:manage", "tedis:read"] },
		} as BaseContext;
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: ownerContext,
		});
		runnerPolicy.listRunnerPolicyRevisions.mockReset().mockResolvedValue([]);
		const inherited = await client.getRunnerPolicy();
		expect(inherited.current).toBeNull();
		expect(inherited.inherited?.routing.rules.map(({ name }) => name)).toEqual([
			"hard",
			"important",
			"mechanical",
			"general",
		]);
		await expect(client.listRunnerPolicyRevisions({})).resolves.toEqual({
			revisions: [],
		});
		expect(runnerPolicy.listRunnerPolicyRevisions).toHaveBeenLastCalledWith(
			expect.anything(),
			"org-1",
			20,
			undefined,
		);
		await client.listRunnerPolicyRevisions({ limit: 5 });
		expect(runnerPolicy.listRunnerPolicyRevisions).toHaveBeenLastCalledWith(
			expect.anything(),
			"org-1",
			5,
			undefined,
		);
		await expect(
			client.listRunnerPolicyRevisions({ limit: 51 }),
		).rejects.toMatchObject({
			cause: {
				issues: [
					expect.objectContaining({
						message: "limit must be between 1 and 50",
					}),
				],
			},
		});
		await expect(
			client.listRunnerPolicyRevisions({ limit: 0 }),
		).rejects.toMatchObject({
			cause: {
				issues: [
					expect.objectContaining({
						message: "limit must be between 1 and 50",
					}),
				],
			},
		});
		const input = {
			expectedRevision: 0,
			policy: {
				...inherited.inherited!,
				runners: ["codex" as const],
			},
		};
		runnerPolicy.appendRunnerPolicyRevision.mockReset().mockResolvedValue({
			revision: 1,
			policy: input.policy,
			updatedAt: new Date(NOW).toISOString(),
			updatedBy: "owner-id",
		});
		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "admin",
			userId: "owner-id",
		});
		await expect(client.setRunnerPolicy(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "owner",
			userId: "owner-id",
		});
		const saved = await client.setRunnerPolicy(input);
		expect(saved).toMatchObject({
			revision: 1,
			updatedBy: "owner-id",
		});
		expect(runnerPolicy.appendRunnerPolicyRevision).toHaveBeenCalledWith(
			base.db,
			{
				...input,
				organizationId: "org-1",
				updatedBy: "owner-id",
				updatedAt: new Date(NOW).toISOString(),
			},
		);
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([saved]);
		await expect(client.getRunnerPolicy()).resolves.toEqual({ current: saved });

		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "admin",
			userId: "admin-id",
		});
		const machineWritesOff = {
			...saved.policy,
			machineWriteMode: "off" as const,
		};
		await expect(
			client.setRunnerPolicy({
				expectedRevision: 1,
				policy: { ...machineWritesOff, coordinated: true },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const adminRevision = {
			...saved,
			revision: 2,
			policy: machineWritesOff,
			updatedBy: "admin-id",
		};
		runnerPolicy.appendRunnerPolicyRevision.mockResolvedValue(adminRevision);
		await expect(
			client.setRunnerPolicy({ expectedRevision: 1, policy: machineWritesOff }),
		).resolves.toEqual(adminRevision);
		expect(runnerPolicy.appendRunnerPolicyRevision).toHaveBeenLastCalledWith(
			base.db,
			expect.objectContaining({
				expectedRevision: 1,
				policy: machineWritesOff,
				updatedBy: "admin-id",
			}),
		);
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([adminRevision]);
		await expect(client.getRunnerPolicy()).resolves.toEqual({
			current: adminRevision,
		});
		const id = "key/aws-bedrock-df628e42-4fb9-4c62-9ba7-4e16fd627199";
		const addedKey = {
			name: "Bedrock Europe",
			kind: "api_key" as const,
			enabled: true,
			billing: "Your own key",
			apiKey: {
				vendor: "aws-bedrock" as const,
				region: "eu-west-1",
				secretRef: "PROVIDER_DF628E424FB94C629BA74E16FD627199_KEY",
			},
			efforts: [],
			models: {},
		};
		const withKey = {
			...machineWritesOff,
			providers: { ...machineWritesOff.providers, [id]: addedKey },
		};
		await expect(
			client.setRunnerPolicy({
				expectedRevision: 2,
				policy: {
					...withKey,
					providers: {
						...withKey.providers,
						[id]: { ...addedKey, useForCodingWork: true },
					},
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const newRevision = { ...adminRevision, revision: 3, policy: withKey };
		runnerPolicy.appendRunnerPolicyRevision.mockResolvedValue(newRevision);
		await expect(
			client.setRunnerPolicy({ expectedRevision: 2, policy: withKey }),
		).resolves.toEqual(newRevision);

		const retryId = "key/aws-bedrock-0b6f6c1e-5d1c-4f43-9e0a-3f1d8f6a7c21";
		const retried = {
			...withKey,
			providers: {
				...withKey.providers,
				[retryId]: {
					...addedKey,
					apiKey: {
						...addedKey.apiKey,
						secretRef: "PROVIDER_0B6F6C1E5D1C4F439E0A3F1D8F6A7C21_KEY",
					},
				},
			},
		};
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([newRevision]);
		const retryRevision = { ...newRevision, revision: 4, policy: retried };
		runnerPolicy.appendRunnerPolicyRevision.mockResolvedValue(retryRevision);
		await expect(
			client.setRunnerPolicy({ expectedRevision: 3, policy: retried }),
		).resolves.toEqual(retryRevision);
		await expect(
			client.setRunnerPolicy({
				expectedRevision: 3,
				policy: {
					...retried,
					providers: {
						...retried.providers,
						[retryId]: {
							...retried.providers[retryId],
							apiKey: {
								...retried.providers[retryId].apiKey,
								secretRef: addedKey.apiKey.secretRef,
							},
						},
					},
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("lets an owner restore provider settings and refuses an administrator any change setRunnerPolicy would refuse", async () => {
		const base = context("org-1");
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: {
				...base,
				env: { ...base.env, CORE_STORE: "postgres" },
				user: { ...base.user!, permissions: ["settings:manage"] },
			} as BaseContext,
		});
		const gateway = {
			name: "Example gateway",
			kind: "gateway" as const,
			enabled: true,
			billing: "Example account",
			efforts: [],
			models: {},
			gateway: {
				type: "openai-compatible" as const,
				baseUrl: "https://gateway.example.com",
				keySecretRef: "GATEWAY_KEY",
			},
		};
		const previous = {
			revision: 1,
			policy: {
				...platformRunnerPolicy,
				providers: { "gateway/example": gateway },
				sourceOrder: ["gateway/example"],
			},
		};
		const current = {
			revision: 2,
			policy: {
				...platformRunnerPolicy,
				providers: {},
				sourceOrder: [],
				machineWriteMode: "off" as const,
				tedixCredits: "off" as const,
			},
		};
		runnerPolicy.listRunnerPolicyRevisions
			.mockReset()
			.mockImplementation(async (_db, _org, _limit, before) =>
				before === 2 ? [previous] : [current],
			);
		runnerPolicy.appendRunnerPolicyRevision
			.mockReset()
			.mockImplementation(async (_db, input) => ({ revision: 3, ...input }));
		gatewayMocks.listOrgSecrets.mockResolvedValue([]);
		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "member",
			userId: "member-id",
		});
		await expect(
			client.restoreRunnerProviders({ revision: 1, expectedRevision: 2 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "admin",
			userId: "admin-id",
		});
		await expect(
			client.restoreRunnerProviders({ revision: 1, expectedRevision: 1 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		await expect(
			client.restoreRunnerProviders({ revision: 1, expectedRevision: 2 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "owner",
			userId: "owner-id",
		});
		await expect(
			client.restoreRunnerProviders({ revision: 1, expectedRevision: 2 }),
		).resolves.toMatchObject({
			revision: 3,
			updatedBy: "owner-id",
			reason: "Restored providers from revision #1",
			policy: {
				...current.policy,
				providers: { "gateway/example": { ...gateway, enabled: false } },
				sourceOrder: previous.policy.sourceOrder,
			},
		});
		expect(runnerPolicy.listRunnerPolicyRevisions).toHaveBeenLastCalledWith(
			base.db,
			"org-1",
			1,
			2,
		);
		expect(gatewayMocks.getOrgSecret).not.toHaveBeenCalled();

		const keyId = "key/aws-bedrock-df628e42-4fb9-4c62-9ba7-4e16fd627199";
		const ownKey = {
			name: "Bedrock Europe",
			kind: "api_key" as const,
			enabled: true,
			billing: "Your own key",
			apiKey: {
				vendor: "aws-bedrock" as const,
				region: "eu-west-1",
				secretRef: "PROVIDER_DF628E424FB94C629BA74E16FD627199_KEY",
			},
			efforts: [],
			models: {},
		};
		const limited = { ...ownKey, monthlySpendLimitUsd: 10 };
		const earlier = {
			revision: 1,
			policy: {
				...platformRunnerPolicy,
				providers: { [keyId]: { ...limited, useForCodingWork: true } },
			},
		};
		const later = {
			revision: 2,
			policy: { ...platformRunnerPolicy, providers: { [keyId]: limited } },
		};
		runnerPolicy.listRunnerPolicyRevisions
			.mockReset()
			.mockImplementation(async (_db, _org, _limit, before) =>
				before === 2 ? [earlier] : [later],
			);
		runnerPolicy.appendRunnerPolicyRevision.mockClear();
		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "admin",
			userId: "admin-id",
		});
		await expect(
			client.restoreRunnerProviders({ revision: 1, expectedRevision: 2 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		earlier.policy.providers[keyId] = ownKey;
		await expect(
			client.restoreRunnerProviders({ revision: 1, expectedRevision: 2 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "owner",
			userId: "owner-id",
		});
		await expect(
			client.restoreRunnerProviders({ revision: 1, expectedRevision: 2 }),
		).resolves.toMatchObject({ revision: 3, updatedBy: "owner-id" });
	});

	it("imports a gateway as an admin with its listed models and encrypted key, on only when its test passes", async () => {
		const base = context("org-1");
		const masterKey = btoa("s".repeat(32));
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: {
				...base,
				env: {
					...base.env,
					CORE_STORE: "postgres",
					SECRETS_MASTER_KEY: masterKey,
				},
				user: { ...base.user!, permissions: ["settings:manage"] },
			} as BaseContext,
		});
		const models = {
			"openai/gpt-5-mini": {
				limit: { context: 400_000, output: 128_000 },
				cost: { input: 0.25, output: 2 },
			},
		};
		const input = {
			expectedRevision: 0,
			gateways: [
				{
					name: "OpenRouter",
					baseUrl: "https://openrouter.ai/api/v1",
					key: "test-import-key",
					models,
				},
				{
					name: "Broken",
					baseUrl: "https://broken.example.com/v1",
					key: "wrong-import-key",
					models,
				},
			],
		};
		const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
			new URL(String(url)).host === "broken.example.com"
				? new Response("denied", { status: 401 })
				: Response.json({ data: [{ id: "openai/gpt-5-mini" }] }),
		);
		vi.stubGlobal("fetch", fetch);
		runnerPolicy.listRunnerPolicyRevisions.mockReset().mockResolvedValue([]);
		runnerPolicy.appendRunnerPolicyRevision
			.mockReset()
			.mockImplementation(
				async (_db, { policy, updatedAt, updatedBy, reason }) => ({
					revision: 1,
					policy,
					updatedAt,
					updatedBy,
					reason,
				}),
			);
		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "member",
			userId: "member-id",
		});
		await expect(client.importOpenCodeGateways(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "admin",
			userId: "admin-id",
		});
		const saved = await client.importOpenCodeGateways(input);
		const provider = saved.policy.providers?.["gateway/openrouter"];
		expect(provider).toMatchObject({
			kind: "gateway",
			enabled: true,
			gateway: {
				type: "openai-compatible",
				baseUrl: input.gateways[0]!.baseUrl,
			},
			models: input.gateways[0]!.models,
		});
		expect(saved.policy.providers?.["gateway/broken"]).toMatchObject({
			kind: "gateway",
			enabled: false,
			gateway: { baseUrl: input.gateways[1]!.baseUrl },
		});
		expect(JSON.stringify(saved)).not.toContain(input.gateways[0]!.key);
		const { newSecrets } =
			runnerPolicy.appendRunnerPolicyRevision.mock.calls[0]![1];
		expect(newSecrets).toHaveLength(2);
		expect(newSecrets).toMatchObject([
			{
				name:
					provider?.gateway?.type === "openai-compatible"
						? provider.gateway.keySecretRef
						: undefined,
				hint: "...-key",
			},
			{},
		]);
		expect(
			await decryptSecret(masterKey, "org-1", newSecrets[0].encryptedValue),
		).toBe(input.gateways[0]!.key);
	});

	it("rejects an import over the gateway or model cap before writing anything", async () => {
		const base = context("org-1");
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: {
				...base,
				env: {
					...base.env,
					CORE_STORE: "postgres",
					SECRETS_MASTER_KEY: btoa("s".repeat(32)),
				},
				user: { ...base.user!, permissions: ["settings:manage"] },
			} as BaseContext,
		});
		membership.getRequestOrganizationMembership.mockResolvedValue({
			status: "active",
			role: "admin",
			userId: "admin-id",
		});
		runnerPolicy.appendRunnerPolicyRevision.mockClear();
		const model = { limit: { context: 1000, output: 100 } };
		const gateway = (index: number, modelCount: number) => ({
			name: `Gateway ${index}`,
			baseUrl: `https://gateway${index}.example.com/v1`,
			key: "test-import-key",
			models: Object.fromEntries(
				Array.from({ length: modelCount }, (_, i) => [`model-${i}`, model]),
			),
		});

		await expect(
			client.importOpenCodeGateways({
				expectedRevision: 0,
				gateways: Array.from({ length: 11 }, (_, i) => gateway(i, 1)),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			client.importOpenCodeGateways({
				expectedRevision: 0,
				gateways: [gateway(0, 101)],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();
	});

	it("starts the supervisor deployment window at UTC midnight when since is omitted", async () => {
		const db = createDbClient(
			createD1Facade(createMigratedSqlite({ foreignKeys: false })),
		);
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: { ...context("org-1"), db },
		});
		const deployments = vi.spyOn(workEvents, "listLiveWorkDeployments");
		try {
			await expect(client.getSupervisorActivity({})).resolves.toEqual({
				total: 0,
				recent: [],
				routing: [],
			});
			expect(deployments).toHaveBeenCalledExactlyOnceWith(
				db,
				"org-1",
				"2026-10-30T00:00:00.000Z",
				NOW,
			);
		} finally {
			deployments.mockRestore();
		}
	});

	it("uses this organization's heartbeat grace for lane freshness", async () => {
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: context("org-1"),
		});
		expect((await client.list({})).data[0]).toMatchObject({
			stale: true,
			staleAfterSeconds: 300,
		});
		mocks.getDispatcherHealthSettings.mockResolvedValue({
			reportStaleAfterSeconds: 600,
		});
		expect((await client.list({})).data[0]).toMatchObject({
			stale: false,
			staleAfterSeconds: 600,
		});
		expect(mocks.getDispatcherHealthSettings).toHaveBeenLastCalledWith(
			expect.anything(),
			"org-1",
		);
	});
	it("derives the organization and assigns the server report timestamp", async () => {
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: context("org-1"),
		});
		const result = await client.report({
			reporterId: row.reporterId,
			executor: row.executor,
			lane: row.lane,
			running: row.running,
			observedAt: row.observedAt,
			lastAdmissionAt: null,
			topReason: { reason: row.topReason, count: row.topReasonCount },
		});

		expect(mocks.upsertDispatcherHealthReport).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ orgId: "org-1", reportedAt: NOW }),
		);
		expect(result.reportedAt).toBe(NOW);
	});

	it("lists the caller organization's current routing revision and report staleness", async () => {
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([{ revision: 3 }]);
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: {
				...context("org-1"),
				env: { ENVIRONMENT: "test", CORE_STORE: "postgres" } as CloudflareEnv,
			},
		});
		const result = await client.list();

		expect(mocks.listDispatcherHealthReports).toHaveBeenCalledWith({}, "org-1");
		expect(runnerPolicy.listRunnerPolicyRevisions).toHaveBeenCalledWith(
			{},
			"org-1",
			1,
		);
		expect(result).toMatchObject({
			reportedAt: NOW,
			currentRoutingRevision: 3,
			data: [
				{
					ageSeconds: 301,
					staleAfterSeconds: 300,
					stale: true,
					topReason: { reason: "session label clash", count: 3 },
				},
			],
		});
	});

	it("distinguishes enabled, disabled and unreported machine write tools", async () => {
		mocks.listDispatcherHealthReports.mockResolvedValue([
			{ ...row, machineTools: ["write_file"] },
			{ ...row, machineTools: ["read_file"] },
			{ ...row, machineTools: [] },
			{ ...row, machineTools: null },
		]);
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: context("org-1"),
		});
		const { data } = await client.list();
		expect(data.map((report) => report.machineWriteEnabled)).toEqual([
			true,
			false,
			false,
			null,
		]);
	});

	it("rejects an authenticated caller without an organization", async () => {
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: context(),
		});
		await expect(client.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.listDispatcherHealthReports).not.toHaveBeenCalled();
	});
});

describe("reported task references", () => {
	const own = "11111111-1111-4111-8111-111111111111";
	const foreign = "22222222-2222-4222-8222-222222222222";
	const done = "33333333-3333-4333-8333-333333333333";
	const hosted = "44444444-4444-4444-8444-444444444444";
	function report() {
		return {
			...row,
			executor: "tenant.build-runner",
			running: true,
			observedAt: NOW,
			reportedAt: NOW,
			duty: {
				id: "configured-service",
				kind: "service",
				state: "running",
				observedAt: NOW,
				lastRunAt: NOW,
				lastExitAt: null,
				lastExitCode: null,
				lastExecutor: "tenant.build-runner",
				restartsLastHour: 0,
				retryAt: null,
				lastProblem: null,
				skips: {
					observedAt: NOW,
					total: 25,
					entries: [own, foreign, done].map((workItemId) => ({
						workItemId,
						reason: "Missing coordinator selection",
						since: NOW,
						retryAt:
							workItemId === own ? "2026-10-30T11:00:00.000Z" : undefined,
					})),
				},
				activity: {
					current: [
						{ id: own, phase: "working", title: "Untrusted title" },
						{ id: foreign, phase: "working", title: "Foreign title" },
					],
					currentCount: 3,
					hostedSessions: [
						{ id: hosted, provider: "codex", title: "Untrusted title" },
						{ id: foreign, provider: "claudeAgent", title: "Foreign title" },
					],
					waiting: [{ id: foreign, reason: "reply", retryAt: null }],
					nextCheckAt: null,
					lastCompleted: {
						id: done,
						title: "Untrusted completion",
						completedAt: NOW,
					},
				},
			},
		};
	}
	it("uses caller-scoped canonical titles, strips inaccessible references and rejects cancelled completion", async () => {
		mocks.listDispatcherHealthReports.mockResolvedValue([report()]);
		mocks.listDispatcherWorkReferences.mockResolvedValue([
			{
				id: own,
				title: "Review build",
				disposition: "accepted",
				completedAt: null,
			},
			{
				id: hosted,
				title: "Check release",
				disposition: "accepted",
				completedAt: null,
			},
			{
				id: done,
				title: "Cancelled build",
				disposition: "cancelled",
				completedAt: null,
			},
		]);
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: context("org-1"),
		});
		const out = await client.list();
		const activity = out.data[0]!.duty!.activity!;
		expect(activity.current).toEqual([
			{ id: own, title: "Review build", phase: "working" },
		]);
		expect(activity.hostedSessions).toEqual([
			{ id: hosted, title: "Check release", provider: "codex" },
		]);
		expect(activity.waiting).toEqual([]);
		expect(activity.lastCompleted).toBeNull();
		expect(
			out.data[0]!.duty!.skips?.entries.map(({ workItemId }) => workItemId),
		).toEqual([own]);
		expect(out.data[0]!.duty!.skips?.entries[0]?.retryAt).toBe(
			"2026-10-30T11:00:00.000Z",
		);
		expect(out.data[0]!.duty!.skips?.total).toBe(23);
		expect(JSON.stringify(out)).not.toContain("Foreign title");
		expect(mocks.listDispatcherWorkReferences).toHaveBeenCalledWith(
			{},
			"org-1",
			expect.arrayContaining([own, foreign, done, hosted]),
		);
	});
	it("reports canonical completion time, not a reporter's claim", async () => {
		mocks.listDispatcherHealthReports.mockResolvedValue([report()]);
		const at = "2026-10-30T10:02:00.000Z";
		mocks.listDispatcherWorkReferences.mockResolvedValue([
			{
				id: done,
				title: "Finished review",
				disposition: "completed",
				completedAt: at,
			},
		]);
		const client = createRouterClient(dispatcherHealthContractRouter, {
			context: context("org-1"),
		});
		expect(
			(await client.list()).data[0]!.duty!.activity!.lastCompleted,
		).toEqual({ id: done, title: "Finished review", completedAt: at });
	});
});
