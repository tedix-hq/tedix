import { createRouterClient } from "@orpc/server";
import { EMPTY_RUNNER_AWAKE_MASK } from "@tedix/api-contract/schemas/runner-throughput";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { insertRoutingDecision } from "@tedix/db/queries/routing-mode";
import * as workEvents from "@tedix/db/queries/work-items/events";
import { saveRunnerThroughput } from "@tedix/db/queries/runner-throughput";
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
	readCurrentRunnerPolicy: vi.fn(),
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
const MASTER_KEY = btoa("s".repeat(32));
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

const laneReport = {
	reporterId: row.reporterId,
	executor: row.executor,
	lane: row.lane,
	running: row.running,
	observedAt: row.observedAt,
	lastAdmissionAt: null,
	topReason: { reason: row.topReason, count: row.topReasonCount },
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

function client(organizationId = "org-1", extra: Partial<BaseContext> = {}) {
	return createRouterClient(dispatcherHealthContractRouter, {
		context: { ...context(organizationId), ...extra },
	});
}

function settingsClient(env: Record<string, string> = {}) {
	const base = context("org-1");
	return client("org-1", {
		env: { ...base.env, SECRETS_MASTER_KEY: MASTER_KEY, ...env },
		user: { ...base.user!, permissions: ["settings:manage", "tedis:read"] },
	});
}

function asRole(role: "member" | "admin" | "owner") {
	membership.getRequestOrganizationMembership.mockResolvedValue({
		status: "active",
		role,
		userId: `${role}-id`,
	});
}

async function storeSecret(value: string) {
	gatewayMocks.getOrgSecret.mockReset().mockResolvedValue({
		encryptedValue: await encryptSecret(MASTER_KEY, "org-1", value),
	});
}

async function rejects(call: Promise<unknown>, code: string) {
	await expect(call).rejects.toMatchObject({ code });
}
const postgres = { CORE_STORE: "postgres" };

beforeEach(() => {
	runnerPolicy.listRunnerPolicyRevisions.mockReset().mockResolvedValue([]);
	runnerPolicy.readCurrentRunnerPolicy.mockReset().mockResolvedValue(undefined);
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
		const providerId = "key/anthropic";
		const secretRef = "ANTHROPIC_KEY";
		const secret = "fictional-test-key";
		const owner = settingsClient();
		runnerPolicy.getOrganizationProviders.mockResolvedValue({
			[providerId]: { apiKey: { vendor: "anthropic", secretRef } },
		});
		await storeSecret(secret);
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
				Response.json({ data: [{ id: "claude-new" }], has_more: false }),
			);
		vi.stubGlobal("fetch", fetch);
		asRole("admin");
		await rejects(owner.listProviderKeyModels({ providerId }), "FORBIDDEN");
		expect(gatewayMocks.getOrgSecret).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();

		asRole("owner");
		await expect(owner.listProviderKeyModels({ providerId })).resolves.toEqual({
			models: ["claude-known", "claude-new"],
		});
		expect(gatewayMocks.getOrgSecret).toHaveBeenCalledExactlyOnceWith(
			{},
			"org-1",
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
	});

	it("shows how to replace a missing gateway header", async () => {
		asRole("owner");
		const stored = {
			encryptedValue: await encryptSecret(MASTER_KEY, "org-1", "test-key"),
		};
		gatewayMocks.getOrgSecret
			.mockReset()
			.mockImplementation(async (_db, _org, ref) =>
				ref === "GATEWAY_KEY" ? stored : null,
			);
		await expect(
			settingsClient().testRunnerGateway({
				gateway: {
					type: "openai-compatible",
					baseUrl: "https://gateway.example.com/v1",
					keySecretRef: "GATEWAY_KEY",
					headerSecretRefs: { "X-Gateway-Token": "GATEWAY_HEADER" },
				},
			}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message:
				"The X-Gateway-Token header is missing. In Settings > Providers, choose Replace key for this gateway and enter the X-Gateway-Token header again.",
		});
	});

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
			const principal = "07f78897-a260-4c54-aa24-c2aee68f0047";
			const model = "workers-ai/model";
			const fixture = {
				kind: "gateway",
				enabled: true,
				gateway,
				models: { [model]: {} },
			};
			const apiKey = "fixture-test-key";
			const agent = client("org-1", {
				env: { ENVIRONMENT: "test", SECRETS_MASTER_KEY: MASTER_KEY },
			} as Partial<BaseContext>);
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockResolvedValueOnce(new Response(null, { status: 404 }))
				.mockResolvedValueOnce(new Response(null, { status: 200 }));
			vi.stubGlobal("fetch", fetch);
			await storeSecret(apiKey);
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
			await rejects(
				agent.verifySavedGateway({ providerId: "gateway/other-test" }),
				"FORBIDDEN",
			);
			await rejects(
				agent.verifySavedGateway({
					providerId,
					baseUrl: "https://other.example",
				} as never),
				"BAD_REQUEST",
			);
			gatewayMocks.verifiedExternalAgent.mockResolvedValueOnce({
				executor: { id: principal },
				ownerBound: true,
			});
			await rejects(agent.verifySavedGateway({ providerId }), "FORBIDDEN");
			expect(gatewayMocks.getOrgSecret).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();

			await expect(agent.verifySavedGateway({ providerId })).resolves.toEqual({
				status: "ok",
				modelRef: `${providerId}/${model}`,
				listedModelCount: 0,
				ok: true,
				latencyMs: 0,
			});
			expect(gatewayMocks.getOrgSecret).toHaveBeenCalledExactlyOnceWith(
				{},
				"org-1",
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
		const stop = new AbortController();
		const primary = await client("org-1", { env }).watchSupervisor(undefined, {
			signal: stop.signal,
		});
		const other = await client("org-2", { env }).watchSupervisor();
		installCoreChangeSink((changes) =>
			announceCoreChanges(env, changes, () => {}),
		);
		try {
			expect((await primary.next()).value).toBe("connected");
			expect((await other.next()).value).toBe("connected");
			const otherNext = other.next().then((result) => result.value);
			await client("org-1", { env }).report({
				...laneReport,
				running: true,
				observedAt: NOW,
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
		const runner = client("org-1", { db });
		const anotherOrg = client("org-2", { db });
		const tedi = client("org-1", {
			db,
			user: undefined,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": "org-1",
				"X-Tedix-Tedi-Id": "00000000-0000-4000-8000-000000000003",
				"X-Tedix-Tedi-Scopes": "mcp:work.read",
			}),
		});
		const hour = Date.parse("2026-10-30T10:00:00Z");
		const mask = (digit: string) =>
			digit.padStart(EMPTY_RUNNER_AWAKE_MASK.length, "0");
		const snapshot = {
			hour,
			revision: 1,
			awakeMask: mask("3"),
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
		for (const report of [
			first,
			{
				...first,
				hours: [{ ...snapshot, revision: 2, events: { admitted: 2 } }],
			},
			first,
			{
				...first,
				sourceId: "00000000-0000-4000-8000-000000000002",
				hours: [{ ...snapshot, awakeMask: mask("6") }],
			},
			{ ...first, machineName: "Other Mac" },
			{ ...first, hours: [{ ...snapshot, hour: hour - 3_600_000 }] },
		]) {
			await runner.reportRunnerThroughput(report);
		}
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
		const bare = { ...snapshot, events: {}, workTypes: {}, routes: {} };
		await runner.reportRunnerThroughput({
			...first,
			sourceId: "00000000-0000-4000-8000-000000000004",
			hours: [
				{
					...bare,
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
					...bare,
					hour: hour - 3_600_000,
					minutes: {
						"10": { events: { settled: 4 }, reasons: {} },
						"50": {
							events: { settled: 1 },
							reasons: {},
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

	it("keeps both hours and their counters when a stored awake mask is empty", async () => {
		const db = createDbClient(
			createD1Facade(createMigratedSqlite({ foreignKeys: false })),
		);
		const machineName = "Example Mac";
		const snapshot = {
			revision: 1,
			outcomes: {},
			workTypes: {},
			skipReasons: {},
			deferralReasons: {},
			routes: {},
		};
		// Seed storage directly because reportRunnerThroughput rejects empty masks.
		await saveRunnerThroughput(db, "org-1", {
			machineName,
			sourceId: "00000000-0000-4000-8000-000000000001",
			hours: [
				{
					...snapshot,
					hour: Date.parse("2026-10-30T10:00:00Z"),
					awakeMask: "",
					events: { admitted: 2 },
				},
				{
					...snapshot,
					hour: Date.parse("2026-10-30T09:00:00Z"),
					awakeMask: "3".padStart(EMPTY_RUNNER_AWAKE_MASK.length, "0"),
					events: { admitted: 1 },
				},
			],
		});

		await expect(
			client("org-1", { db }).listRunnerThroughput({ machineName, hours: 2 }),
		).resolves.toMatchObject({
			hours: [
				{
					hourStartedAt: "2026-10-30T10:00:00.000Z",
					awakeSeconds: 0,
					events: { admitted: 2 },
				},
				{
					hourStartedAt: "2026-10-30T09:00:00.000Z",
					awakeSeconds: 20,
					events: { admitted: 1 },
				},
			],
		});
	});

	it("inherits the platform policy until the authenticated owner saves revision one", async () => {
		const owner = settingsClient(postgres);
		const inherited = await owner.getRunnerPolicy();
		expect(inherited.current).toBeNull();
		await owner.listRunnerPolicyRevisions({});
		expect(runnerPolicy.listRunnerPolicyRevisions).toHaveBeenLastCalledWith(
			{},
			"org-1",
			20,
			undefined,
		);
		const input = {
			expectedRevision: 0,
			policy: { ...inherited.inherited!, runners: ["codex" as const] },
		};
		runnerPolicy.appendRunnerPolicyRevision
			.mockReset()
			.mockImplementation(async (_db, value) => ({
				revision: value.expectedRevision + 1,
				...value,
			}));
		asRole("admin");
		await rejects(owner.setRunnerPolicy(input), "FORBIDDEN");
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		asRole("owner");
		const saved = await owner.setRunnerPolicy(input);
		expect(saved).toMatchObject({ revision: 1, updatedBy: "owner-id" });
		expect(runnerPolicy.appendRunnerPolicyRevision).toHaveBeenCalledWith(
			{},
			{
				...input,
				organizationId: "org-1",
				updatedBy: "owner-id",
				updatedAt: NOW,
			},
		);
		runnerPolicy.readCurrentRunnerPolicy.mockResolvedValue(saved);
		await expect(owner.getRunnerPolicy()).resolves.toEqual({ current: saved });
		await owner.getRunnerPolicy();
		expect(runnerPolicy.readCurrentRunnerPolicy).toHaveBeenLastCalledWith(
			{},
			"org-1",
			saved,
		);

		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([saved]);
		asRole("admin");
		const machineWritesOff = {
			...saved.policy,
			machineWriteMode: "off" as const,
		};
		await rejects(
			owner.setRunnerPolicy({
				expectedRevision: 1,
				policy: { ...machineWritesOff, coordinated: true },
			}),
			"FORBIDDEN",
		);
		const adminRevision = await owner.setRunnerPolicy({
			expectedRevision: 1,
			policy: machineWritesOff,
		});
		expect(adminRevision).toMatchObject({
			revision: 2,
			policy: machineWritesOff,
			updatedBy: "admin-id",
		});
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([adminRevision]);
		const id = "key/aws-bedrock-df628e42-4fb9-4c62-9ba7-4e16fd627199";
		const addedKey = bedrockKey(
			"PROVIDER_DF628E424FB94C629BA74E16FD627199_KEY",
		);
		const withKey = {
			...machineWritesOff,
			providers: { ...machineWritesOff.providers, [id]: addedKey },
		};
		await rejects(
			owner.setRunnerPolicy({
				expectedRevision: 2,
				policy: {
					...withKey,
					providers: {
						...withKey.providers,
						[id]: { ...addedKey, useForCodingWork: true },
					},
				},
			}),
			"FORBIDDEN",
		);

		const newRevision = await owner.setRunnerPolicy({
			expectedRevision: 2,
			policy: withKey,
		});
		expect(newRevision).toMatchObject({ revision: 3, policy: withKey });

		const retryId = "key/aws-bedrock-0b6f6c1e-5d1c-4f43-9e0a-3f1d8f6a7c21";
		const retried = (secretRef: string) => ({
			...withKey,
			providers: { ...withKey.providers, [retryId]: bedrockKey(secretRef) },
		});
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([newRevision]);
		const fresh = retried("PROVIDER_0B6F6C1E5D1C4F439E0A3F1D8F6A7C21_KEY");
		await expect(
			owner.setRunnerPolicy({ expectedRevision: 3, policy: fresh }),
		).resolves.toMatchObject({ revision: 4, policy: fresh });
		await rejects(
			owner.setRunnerPolicy({
				expectedRevision: 3,
				policy: retried(addedKey.apiKey.secretRef),
			}),
			"FORBIDDEN",
		);
	});

	it("lets an owner restore provider settings and refuses an administrator any change setRunnerPolicy would refuse", async () => {
		const owner = settingsClient(postgres);
		const restore = () =>
			owner.restoreRunnerProviders({ revision: 1, expectedRevision: 2 });
		const history = (earlier: object, later: object) =>
			runnerPolicy.listRunnerPolicyRevisions
				.mockReset()
				.mockImplementation(async (_db, _org, _limit, before) =>
					before === 2 ? [earlier] : [later],
				);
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
		history(previous, current);
		runnerPolicy.appendRunnerPolicyRevision
			.mockReset()
			.mockImplementation(async (_db, input) => ({ revision: 3, ...input }));
		gatewayMocks.listOrgSecrets.mockResolvedValue([]);
		asRole("member");
		await rejects(restore(), "FORBIDDEN");
		asRole("admin");
		await rejects(
			owner.restoreRunnerProviders({ revision: 1, expectedRevision: 1 }),
			"CONFLICT",
		);
		await rejects(restore(), "FORBIDDEN");
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		asRole("owner");
		await expect(restore()).resolves.toMatchObject({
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
			{},
			"org-1",
			1,
			2,
		);
		expect(gatewayMocks.getOrgSecret).not.toHaveBeenCalled();

		const keyId = "key/aws-bedrock-df628e42-4fb9-4c62-9ba7-4e16fd627199";
		const ownKey = bedrockKey("PROVIDER_DF628E424FB94C629BA74E16FD627199_KEY");
		const limited = { ...ownKey, monthlySpendLimitUsd: 10 };
		const earlier = {
			revision: 1,
			policy: {
				...platformRunnerPolicy,
				providers: { [keyId]: { ...limited, useForCodingWork: true } },
			},
		};
		history(earlier, {
			revision: 2,
			policy: { ...platformRunnerPolicy, providers: { [keyId]: limited } },
		});
		runnerPolicy.appendRunnerPolicyRevision.mockClear();
		asRole("admin");
		await rejects(restore(), "FORBIDDEN");
		earlier.policy.providers[keyId] = ownKey;
		await rejects(restore(), "FORBIDDEN");
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		asRole("owner");
		await expect(restore()).resolves.toMatchObject({
			revision: 3,
			updatedBy: "owner-id",
		});
	});

	it("imports a gateway as an admin with its listed models and encrypted key, on only when its test passes", async () => {
		const admin = settingsClient(postgres);
		const models = {
			"openai/gpt-5-mini": {
				limit: { context: 400_000, output: 128_000 },
				cost: { input: 0.25, output: 2 },
			},
		};
		const [openRouter, broken] = [
			["OpenRouter", "https://openrouter.ai/api/v1", "test-import-key"],
			["Broken", "https://broken.example.com/v1", "wrong-import-key"],
		].map(([name, baseUrl, key]) => ({ name, baseUrl, key, models }));
		const input = { expectedRevision: 0, gateways: [openRouter!, broken!] };
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof globalThis.fetch>(async (url) =>
				new URL(String(url)).host === "broken.example.com"
					? new Response("denied", { status: 401 })
					: Response.json({ data: [{ id: "openai/gpt-5-mini" }] }),
			),
		);
		runnerPolicy.appendRunnerPolicyRevision
			.mockReset()
			.mockImplementation(async (_db, input) => ({ revision: 1, ...input }));
		asRole("member");
		await rejects(admin.importOpenCodeGateways(input), "FORBIDDEN");
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		asRole("admin");
		const saved = await admin.importOpenCodeGateways(input);
		const provider = saved.policy.providers?.["gateway/openrouter"];
		expect(provider).toMatchObject({
			kind: "gateway",
			enabled: true,
			gateway: { type: "openai-compatible", baseUrl: openRouter!.baseUrl },
			models,
		});
		expect(saved.policy.providers?.["gateway/broken"]).toMatchObject({
			kind: "gateway",
			enabled: false,
			gateway: { baseUrl: broken!.baseUrl },
		});
		expect(JSON.stringify(saved)).not.toContain(openRouter!.key);
		const { newSecrets } =
			runnerPolicy.appendRunnerPolicyRevision.mock.calls[0]![1];
		expect(newSecrets).toMatchObject([
			{
				name: (provider?.gateway as { keySecretRef?: string }).keySecretRef,
				hint: "...-key",
			},
			{},
		]);
		expect(
			await decryptSecret(MASTER_KEY, "org-1", newSecrets[0].encryptedValue),
		).toBe(openRouter!.key);
	});

	it("rejects an import over the gateway or model cap before writing anything", async () => {
		const admin = settingsClient(postgres);
		asRole("admin");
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
		for (const gateways of [
			Array.from({ length: 11 }, (_, i) => gateway(i, 1)),
			[gateway(0, 101)],
		]) {
			await rejects(
				admin.importOpenCodeGateways({ expectedRevision: 0, gateways }),
				"BAD_REQUEST",
			);
		}
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();
	});

	it("derives the organization and assigns the server report timestamp", async () => {
		const result = await client().report(laneReport);
		expect(mocks.upsertDispatcherHealthReport).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ orgId: "org-1", reportedAt: NOW }),
		);
		expect(result.reportedAt).toBe(NOW);
	});

	it("lists the caller organization's routing revision and judges staleness by its heartbeat grace", async () => {
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([{ revision: 3 }]);
		const reader = client("org-1", {
			env: { ENVIRONMENT: "test", ...postgres } as CloudflareEnv,
		});
		await expect(reader.list()).resolves.toMatchObject({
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
		expect(mocks.listDispatcherHealthReports).toHaveBeenCalledWith({}, "org-1");
		expect(mocks.getDispatcherHealthSettings).toHaveBeenCalledWith({}, "org-1");
		expect(runnerPolicy.listRunnerPolicyRevisions).toHaveBeenCalledWith(
			{},
			"org-1",
			1,
		);
		mocks.getDispatcherHealthSettings.mockResolvedValue({
			reportStaleAfterSeconds: 600,
		});
		expect((await reader.list({})).data[0]).toMatchObject({
			stale: false,
			staleAfterSeconds: 600,
		});
	});

	it("reads supervisor deployments for the caller organization from UTC midnight", async () => {
		const db = createDbClient(
			createD1Facade(createMigratedSqlite({ foreignKeys: false })),
		);
		const deployments = vi.spyOn(workEvents, "listLiveWorkDeployments");
		await expect(
			client("org-1", { db }).getSupervisorActivity({}),
		).resolves.toEqual({ total: 0, recent: [], routing: [] });
		expect(deployments).toHaveBeenCalledExactlyOnceWith(
			db,
			"org-1",
			"2026-10-30T00:00:00.000Z",
			NOW,
		);
		deployments.mockRestore();
	});

	it("finds Work Item routing decisions in the requested window even after 30 newer decisions", async () => {
		const db = createDbClient(
			createD1Facade(createMigratedSqlite({ foreignKeys: false })),
		);
		const decision = {
			organizationId: "org-1",
			mode: "adaptive",
			modeSource: "default",
			status: "ok",
			offered: ["codex"],
			model: "test-model",
			latencyMs: 1,
		} satisfies Omit<
			Parameters<typeof insertRoutingDecision>[1],
			"id" | "createdAt"
		>;
		for (let index = 0; index < 30; index++) {
			await insertRoutingDecision(db, {
				...decision,
				id: `unlinked-${index}`,
				createdAt: NOW,
			});
		}
		const since = "2026-10-30T09:00:00.000Z";
		const workItemId = "11111111-1111-4111-8111-111111111111";
		await insertRoutingDecision(db, {
			...decision,
			id: "in-window",
			workItemId,
			createdAt: since,
		});
		await insertRoutingDecision(db, {
			...decision,
			id: "before-window",
			workItemId,
			createdAt: "2026-10-30T08:59:59.999Z",
		});

		const { routing } = await client("org-1", { db }).getSupervisorActivity({
			since: "2026-10-30T09:00:00Z",
		});
		expect(routing).toMatchObject([{ id: "in-window", workItemId, at: since }]);
	});

	it("rejects an authenticated caller without an organization", async () => {
		await rejects(
			createRouterClient(dispatcherHealthContractRouter, {
				context: context(),
			}).list(),
			"FORBIDDEN",
		);
		expect(mocks.listDispatcherHealthReports).not.toHaveBeenCalled();
	});
});

function bedrockKey(secretRef: string) {
	return {
		name: "Bedrock Europe",
		kind: "api_key" as const,
		enabled: true,
		billing: "Your own key",
		apiKey: { vendor: "aws-bedrock" as const, region: "eu-west-1", secretRef },
		efforts: [],
		models: {},
	};
}

describe("reported task references", () => {
	const own = "11111111-1111-4111-8111-111111111111";
	const foreign = "22222222-2222-4222-8222-222222222222";
	const done = "33333333-3333-4333-8333-333333333333";
	const hosted = "44444444-4444-4444-8444-444444444444";
	const reference = (
		id: string,
		title: string,
		disposition: string,
		completedAt: string | null = null,
	) => ({ id, title, disposition, completedAt });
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
	beforeEach(() => {
		mocks.listDispatcherHealthReports.mockResolvedValue([report()]);
	});

	it("uses caller-scoped canonical titles, strips inaccessible references and rejects cancelled completion", async () => {
		mocks.listDispatcherWorkReferences.mockResolvedValue([
			reference(own, "Review build", "accepted"),
			reference(hosted, "Check release", "accepted"),
			reference(done, "Cancelled build", "cancelled"),
		]);
		const out = await client().list();
		const { activity, skips } = out.data[0]!.duty!;
		expect(activity!.current).toEqual([
			{ id: own, title: "Review build", phase: "working" },
		]);
		expect(activity!.hostedSessions).toEqual([
			{ id: hosted, title: "Check release", provider: "codex" },
		]);
		expect(activity!.waiting).toEqual([]);
		expect(activity!.lastCompleted).toBeNull();
		expect(skips?.entries.map(({ workItemId }) => workItemId)).toEqual([own]);
		expect(skips?.entries[0]?.retryAt).toBe("2026-10-30T11:00:00.000Z");
		expect(skips?.total).toBe(23);
		expect(JSON.stringify(out)).not.toContain("Foreign title");
		expect(mocks.listDispatcherWorkReferences).toHaveBeenCalledWith(
			{},
			"org-1",
			expect.arrayContaining([own, foreign, done, hosted]),
		);
	});

	it("reports canonical completion time, not a reporter's claim", async () => {
		const at = "2026-10-30T10:02:00.000Z";
		mocks.listDispatcherWorkReferences.mockResolvedValue([
			reference(done, "Finished review", "completed", at),
		]);
		expect(
			(await client().list()).data[0]!.duty!.activity!.lastCompleted,
		).toEqual({ id: done, title: "Finished review", completedAt: at });
	});
});
