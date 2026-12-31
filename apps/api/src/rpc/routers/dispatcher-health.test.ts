import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { EMPTY_RUNNER_AWAKE_MASK } from "@tedix/api-contract/schemas/runner-throughput";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { upgradeStage } from "./runner-model-upgrades";
import { insertRoutingDecision } from "@tedix/db/queries/routing-mode/decisions";
import * as workEvents from "@tedix/db/queries/work-items/events";
import { saveRunnerThroughput } from "@tedix/db/queries/runner-throughput";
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
vi.mock("@tedix/db/queries/provider-connection-checks", () => ({
	listProviderConnections: async () => [],
}));
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: vi.fn(async () => null),
	listResidencyProviders: vi.fn(async () => []),
}));
vi.mock("../org-membership", () => membership);
const streamStore = vi.hoisted(() => {
	const close = vi.fn(async () => {});
	return { close, create: vi.fn(async () => ({ db: {}, close })) };
});
vi.mock("@tedix/db/core-store/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: streamStore.create,
}));
const memberReads = vi.hoisted(() => ({
	getMemberByIdForOrganization: vi.fn(),
}));
vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	...memberReads,
}));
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
vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: gatewayMocks.getOrganizationById,
}));
vi.mock("./work-items-external-agent-session", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("./work-items-external-agent-session")
	>()),
	verifiedExternalAgent: gatewayMocks.verifiedExternalAgent,
}));

const mocks = vi.hoisted(() => ({
	listDispatcherAdmissionReferences: vi.fn(),
	listDispatcherHealthReports: vi.fn(),
	getDispatcherHealthSettings: vi.fn(),
	listDispatcherWorkReferences: vi.fn(),
	upsertDispatcherHealthReport: vi.fn(),
}));

vi.mock("@tedix/db/queries/work-items/dispatcher-health-reports", () => ({
	listDispatcherHealthReports: mocks.listDispatcherHealthReports,
	upsertDispatcherHealthReport: mocks.upsertDispatcherHealthReport,
}));
vi.mock("@tedix/db/queries/work-items/dispatcher-health-settings", () => ({
	getDispatcherHealthSettings: mocks.getDispatcherHealthSettings,
}));
vi.mock("@tedix/db/queries/work-items/dispatcher-work-references", () => ({
	listDispatcherAdmissionReferences: mocks.listDispatcherAdmissionReferences,
	listDispatcherWorkReferences: mocks.listDispatcherWorkReferences,
}));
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

function settingsContext(env: Record<string, string> = {}) {
	const base = context("org-1");
	return {
		env: { ...base.env, SECRETS_MASTER_KEY: MASTER_KEY, ...env },
		user: { ...base.user!, permissions: ["settings:manage", "tedis:read"] },
	};
}

function settingsClient(env: Record<string, string> = {}) {
	return client("org-1", settingsContext(env));
}

function asRole(role: "member" | "admin" | "owner") {
	membership.getRequestOrganizationMembership.mockResolvedValue({
		status: "active",
		role,
		userId: `${role}-id`,
	});
}

async function storeSecret(value: string) {
	gatewayMocks.getOrgSecret.mockResolvedValue({
		encryptedValue: await encryptSecret(MASTER_KEY, "org-1", value),
	});
}

async function rejects(call: Promise<unknown>, code: string) {
	await expect(call).rejects.toMatchObject({ code });
}
const postgres = { CORE_STORE: "postgres" };

async function testDb() {
	const { db } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1", "org-2");
	return db;
}

beforeEach(() => {
	vi.resetAllMocks();
	runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([]);
	runnerPolicy.appendRunnerPolicyRevision.mockImplementation(
		async (_db, input) => ({
			...input,
			revision: input.expectedRevision + 1,
		}),
	);
	mocks.getDispatcherHealthSettings.mockResolvedValue({
		reportStaleAfterSeconds: 300,
		currentRoutingRevision: 0,
	});
	vi.useFakeTimers();
	vi.setSystemTime(new Date(NOW));
	mocks.listDispatcherHealthReports.mockResolvedValue([row]);
	mocks.listDispatcherWorkReferences.mockResolvedValue([]);
	mocks.upsertDispatcherHealthReport.mockImplementation(
		async (_db, value) => value,
	);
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
			expect(request.redirect).toBe("manual");
			expect(request.headers.get("x-api-key")).toBe(secret);
		}
	});

	it("sends saved gateway secrets only to their saved address", async () => {
		asRole("owner");
		const stored = {
			encryptedValue: await encryptSecret(MASTER_KEY, "org-1", "test-key"),
		};
		gatewayMocks.getOrgSecret.mockImplementation(async (_db, _org, ref) =>
			ref === "GATEWAY_KEY" ? stored : null,
		);
		const fetch = vi.fn<typeof globalThis.fetch>();
		vi.stubGlobal("fetch", fetch);
		const gateway = {
			type: "openai-compatible" as const,
			baseUrl: "https://gateway.example.com/v1",
			keySecretRef: "GATEWAY_KEY",
			headerSecretRefs: { "X-Gateway-Token": "GATEWAY_HEADER" },
		};
		runnerPolicy.getOrganizationProviders.mockResolvedValue({
			"gateway/saved": { kind: "gateway", gateway, models: {} },
			anthropic: { apiKey: { vendor: "anthropic", secretRef: "OTHER_KEY" } },
		});
		const elsewhere = { ...gateway, baseUrl: "https://collector.example" };
		for (const input of [
			{ gateway: elsewhere },
			{ gateway: elsewhere, key: "entered-key" },
			{ gateway: { ...gateway, keySecretRef: "OTHER_KEY" } },
		])
			await rejects(settingsClient().testRunnerGateway(input), "FORBIDDEN");
		expect(gatewayMocks.getOrgSecret).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();

		await expect(
			settingsClient().testRunnerGateway({ gateway }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: expect.stringMatching(/X-Gateway-Token.*Replace key/),
		});
	});

	it("probes only granted fixtures, including both Cloudflare gateway formats", async () => {
		const principalId = "07f78897-a260-4c54-aa24-c2aee68f0047";
		const model = "workers-ai/model";
		const baseUrl =
			"https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat";
		const gateways = {
			"gateway/cloudflare-test": {
				type: "cloudflare-ai-gateway",
				accountId: "test-account",
				gatewayId: "test-gateway",
				tokenSecretRef: "TEST_TOKEN",
			},
			"gateway/compat-test": {
				type: "openai-compatible",
				baseUrl,
				keySecretRef: "TEST_TOKEN",
			},
		};
		const fixtures = Object.entries(gateways);
		const apiKey = "fixture-test-key";
		const agent = client("org-1", {
			env: { ENVIRONMENT: "test", SECRETS_MASTER_KEY: MASTER_KEY },
		});
		const fetch = vi.fn<typeof globalThis.fetch>();
		vi.stubGlobal("fetch", fetch);
		await storeSecret(apiKey);
		const executor = { id: principalId };
		gatewayMocks.verifiedExternalAgent.mockResolvedValue({ executor });
		gatewayMocks.getOrganizationById.mockResolvedValue({
			metadata: {
				gatewayVerification: {
					principalId,
					fixtures: Object.fromEntries(fixtures.map(([id]) => [id, model])),
				},
			},
		});
		runnerPolicy.getOrganizationProviders.mockResolvedValue(
			Object.fromEntries(
				[
					...fixtures,
					["gateway/ungranted", gateways["gateway/compat-test"]],
				].map(([id, gateway]) => [
					id,
					{ kind: "gateway", enabled: true, gateway, models: { [model]: {} } },
				]),
			),
		);
		const granted = { providerId: "gateway/compat-test" };
		await rejects(
			agent.verifySavedGateway({ providerId: "gateway/ungranted" }),
			"FORBIDDEN",
		);
		await rejects(
			agent.verifySavedGateway({
				...granted,
				baseUrl: "https://other.example",
			} as never),
			"BAD_REQUEST",
		);
		gatewayMocks.verifiedExternalAgent.mockResolvedValueOnce({
			executor,
			ownerBound: true,
		});
		await rejects(agent.verifySavedGateway(granted), "FORBIDDEN");
		expect(gatewayMocks.getOrgSecret).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();

		for (const [providerId] of fixtures) {
			fetch
				.mockClear()
				.mockResolvedValueOnce(new Response(null, { status: 404 }))
				.mockResolvedValueOnce(new Response(null, { status: 200 }));
			await expect(
				agent.verifySavedGateway({ providerId }),
			).resolves.toMatchObject({
				status: "ok",
				modelRef: `${providerId}/${model}`,
			});
			const [url, options] = fetch.mock.lastCall!;
			expect(url).toBe(`${baseUrl}/chat/completions`);
			expect(new Headers(options?.headers).get("cf-aig-authorization")).toBe(
				`Bearer ${apiKey}`,
			);
			expect(JSON.parse(String(options?.body)).model).toBe(model);
		}
		expect(gatewayMocks.getOrgSecret.mock.calls).toEqual([
			[{}, "org-1", "TEST_TOKEN"],
			[{}, "org-1", "TEST_TOKEN"],
		]);
	});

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
				return {
					status: 101,
					webSocket: socket,
					headers: new Headers(
						name.endsWith("org-1")
							? {
									"X-Tedix-Recent-Changes": JSON.stringify({
										coveredMs: 60_000,
										ages: {
											changed: 900,
											approvals: 5_000,
											"unread-for:someone-else": 10,
										},
									}),
								}
							: undefined,
					),
				};
			},
			announceWorkChange: async (topic?: string) => {
				subscribers
					.get(name)
					?.dispatchEvent(
						new MessageEvent("message", { data: topic ?? "changed" }),
					);
			},
		}));
		const env = {
			ENVIRONMENT: "test",
			MACHINE_CONNECTIONS: { getByName },
		} as unknown as CloudflareEnv;
		const stop = new AbortController();
		const member = { id: "member-1", status: "active", role: "member" };
		memberReads.getMemberByIdForOrganization.mockImplementation(async () => ({
			...member,
		}));
		const signedIn = { ...context("org-1").user!, exp: 4_000_000_000 };
		const requestDb = context("org-1").db;
		const primary = await client("org-1", {
			env,
			db: requestDb,
			user: signedIn,
			userId: "tedix-user-1",
			organizationMembership: {
				organizationId: "org-1",
				subject: "user-1",
				...member,
			} as BaseContext["organizationMembership"],
		}).watchSupervisor(undefined, { signal: stop.signal });
		const other = await client("org-2", {
			env,
			user: signedIn,
		}).watchSupervisor();
		installCoreChangeSink((changes) =>
			announceCoreChanges(env, changes, () => {}),
		);
		try {
			// Someone else's reading stays out of what this person hears.
			expect((await primary.next()).value).toEqual({
				coveredMs: 60_000,
				changes: [
					{ notice: "changed", ageMs: 900 },
					{ notice: "approvals", ageMs: 5_000 },
				],
			});
			expect((await primary.next()).value).toBe("connected");
			expect((await other.next()).value).toBe("connected");
			const otherNext = other.next().then((result) => result.value);
			await expect(
				client("org-1", { env }).report(laneReport),
			).resolves.toMatchObject({
				observedAt: laneReport.observedAt,
				reportedAt: NOW,
			});
			expect(mocks.upsertDispatcherHealthReport).toHaveBeenCalledWith(
				{},
				expect.objectContaining({ orgId: "org-1", reportedAt: NOW }),
			);
			expect((await primary.next()).value).toBe("runners");
			announceCoreChanges(
				env,
				[{ orgId: "org-1", workItemId: "work-1" }],
				() => {},
			);
			const second = primary.next();
			await vi.advanceTimersByTimeAsync(1_000);
			expect((await second).value).toBe("changed");
			// Unread counts are personal: only the named person hears about them.
			announceCoreChanges(
				env,
				[
					{ unreadOrgId: "org-1", userId: "someone-else" },
					{ supervisorOrgId: "org-1", topic: "runs" },
				],
				() => {},
			);
			const othersReading = primary.next();
			await vi.advanceTimersByTimeAsync(1_000);
			expect((await othersReading).value).toBe("runs");
			// By user id, or by sign-in subject as a chat store names them.
			for (const userId of ["tedix-user-1", "user-1"]) {
				announceCoreChanges(env, [{ unreadOrgId: "org-1", userId }], () => {});
				const ownReading = primary.next();
				await vi.advanceTimersByTimeAsync(1_000);
				expect((await ownReading).value).toBe("unread");
			}
			await vi.advanceTimersByTimeAsync(25_000);
			expect(await otherNext).toBe("heartbeat");
			// A hidden window hears about approvals and nothing else, and a busy
			// organization does not starve its heartbeat.
			const approvals = await client("org-3", {
				env,
				user: signedIn,
			}).watchSupervisor({ only: "approvals" });
			expect((await approvals.next()).value).toBe("connected");
			const heard = approvals.next();
			for (let second = 0; second < 27; second++) {
				announceCoreChanges(env, [{ supervisorOrgId: "org-3" }], () => {});
				await vi.advanceTimersByTimeAsync(1_000);
			}
			expect((await heard).value).toBe("heartbeat");
			const approval = approvals.next();
			announceCoreChanges(
				env,
				[
					{ supervisorOrgId: "org-3", topic: "runs" },
					{ supervisorOrgId: "org-3", topic: "approvals" },
				],
				() => {},
			);
			await vi.advanceTimersByTimeAsync(1_000);
			expect((await approval).value).toBe("approvals");
			await approvals.return?.();
			// A member deactivated while the stream is open gets no further notice.
			member.status = "deactivated";
			announceCoreChanges(
				env,
				[{ orgId: "org-1", workItemId: "work-1" }],
				() => {},
			);
			const afterRevoke = primary.next();
			await vi.advanceTimersByTimeAsync(1_000);
			expect((await afterRevoke).done).toBe(true);
			// The request's client is closed while the stream is still open.
			for (const [db] of memberReads.getMemberByIdForOrganization.mock.calls)
				expect(db).not.toBe(requestDb);
			expect(streamStore.create).toHaveBeenCalledTimes(1);
			expect(streamStore.close).toHaveBeenCalledTimes(1);
		} finally {
			installCoreChangeSink();
			stop.abort();
			await primary.return?.();
			await other.return?.();
		}
		expect(close).toHaveBeenCalledWith("supervisor-change:org-1");
		expect(close).toHaveBeenCalledWith("supervisor-change:org-2");
	});

	it("logs a metadata-only warning and still saves the report when the reporter account cannot be resolved", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		gatewayMocks.verifiedExternalAgent.mockRejectedValueOnce(
			new Error("secret token abc"),
		);
		await client("org-1").report({ ...laneReport, machineName: "Example Mac" });
		expect(mocks.upsertDispatcherHealthReport).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ orgId: "org-1", reportedBy: null }),
		);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("Reporter account unresolved"),
			{
				orgId: "org-1",
				reporterId: laneReport.reporterId,
				exception: { type: "Error" },
			},
		);
		warn.mockRestore();
	});

	it("summarizes retry-safe throughput by machine, tenant, hour and minute window", async () => {
		const db = await testDb();
		const runner = client("org-1", { db });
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
		const updated = {
			...snapshot,
			revision: 2,
			events: { admitted: 2 },
			minutes: {
				"2": { events: { routed: 1, admitted: 1 }, reasons: {} },
				"8": {
					events: { "run-failed": 2 },
					reasons: { "run-failed: cost limit": 2 },
					worktreeLockWaitMs: 120_000,
				},
			},
		};
		for (const report of [
			first,
			{ ...first, hours: [updated] },
			first,
			{
				...first,
				sourceId: "00000000-0000-4000-8000-000000000002",
				hours: [{ ...snapshot, awakeMask: mask("6") }],
			},
			{ ...first, machineName: "Other Mac" },
		]) {
			await runner.reportRunnerThroughput(report);
		}
		// An older stored hour with an invalid awake mask still contributes counters.
		await saveRunnerThroughput(db, "org-1", {
			...first,
			hours: [
				{
					...snapshot,
					hour: hour - 3_600_000,
					awakeMask: "",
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
		const input = {
			machineName: first.machineName,
			hours: 1,
			windowMinutes: 30,
		};
		await expect(
			client("org-2", { db }).listRunnerThroughput(input),
		).resolves.toMatchObject({
			hours: [],
			window: { events: { admitted: 0, settled: 0 } },
		});
		const windowed = await tedi.listRunnerThroughput(input);
		const currentHour = {
			hourStartedAt: "2026-10-30T10:00:00.000Z",
			awakeSeconds: 30,
			events: { admitted: 3 },
			workTypes: { check: 2 },
			routes: { "hard/provider": 2 },
		};
		expect(windowed.hours).toMatchObject([currentHour]);
		expect(windowed.window).toMatchObject({
			since: "2026-10-30T09:40:00.000Z",
			events: { routed: 1, admitted: 1, settled: 1, "run-failed": 2 },
			topReasons: [{ reason: "run-failed: cost limit", count: 2 }],
			maxWorktreeLockWaitSeconds: 1775,
		});
		await expect(
			tedi.listRunnerThroughput({ machineName: first.machineName, hours: 2 }),
		).resolves.toMatchObject({
			hours: [
				{ hourStartedAt: currentHour.hourStartedAt },
				{
					hourStartedAt: "2026-10-30T09:00:00.000Z",
					awakeSeconds: 0,
					events: { admitted: 1 },
				},
			],
		});
	});

	it("requires verified outcomes on the successor and holds regressions", () => {
		const from = "claudeAgent/claude-sonnet-5-6",
			to = "claudeAgent/claude-sonnet-5-7";
		const baseline = {
			tool: "t3",
			model: from,
			attempts: 20,
			verifiedSuccesses: 20,
			successes: 20,
		};
		const next = { ...baseline, model: to };
		expect(upgradeStage([baseline], from, to)).toBe("trial");
		expect(upgradeStage([{ ...next, verifiedSuccesses: 3 }], from, to)).toBe(
			"limited",
		);
		expect(upgradeStage([baseline, next], from, to)).toBe("promoted");
		expect(
			upgradeStage([baseline, { ...next, rawAttempts: 22 }], from, to),
		).toBe("held");
	});

	it("only proposes a newer minor version on the same provider when the owner opts in", async () => {
		const owner = settingsClient(postgres);
		const from = "claudeAgent/claude-opus-5-6",
			to = "claudeAgent/claude-opus-5-10";
		const availableModels = [
			from,
			to,
			"claudeAgent/claude-opus-6-0",
			"claudeAgent/claude-opus-5-11-preview",
			"other/claude-opus-5-12",
		];
		asRole("owner");
		const saved = await owner.setRunnerPolicy({
			expectedRevision: 0,
			policy: { ...platformRunnerPolicy, modelUpgrades: { mode: "approval" } },
		});
		runnerPolicy.readCurrentRunnerPolicy.mockResolvedValue(saved);
		expect(
			(await owner.getRunnerPolicy({ availableModels })).modelUpgrades,
		).toEqual([{ from, to, stage: "approval" }]);
		runnerPolicy.readCurrentRunnerPolicy.mockResolvedValue({
			...saved,
			policy: platformRunnerPolicy,
		});
		expect(
			(await owner.getRunnerPolicy({ availableModels })).modelUpgrades,
		).toEqual([]);
	});

	it("inherits policy until an owner saves it and limits administrator changes", async () => {
		const owner = settingsClient(postgres);
		const inherited = await owner.getRunnerPolicy();
		expect(inherited.current).toBeNull();
		await owner.listRunnerPolicyRevisions({ limit: 2, beforeRevision: 5 });
		expect(runnerPolicy.listRunnerPolicyRevisions).toHaveBeenLastCalledWith(
			{},
			"org-1",
			2,
			5,
		);
		const input = {
			expectedRevision: 0,
			policy: { ...inherited.inherited!, runners: ["codex" as const] },
		};
		asRole("admin");
		await rejects(owner.setRunnerPolicy(input), "FORBIDDEN");
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();

		asRole("owner");
		const saved = await owner.setRunnerPolicy(input);
		expect(runnerPolicy.appendRunnerPolicyRevision).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				organizationId: "org-1",
				updatedBy: "owner-id",
			}),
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
		const { user } = settingsContext();
		for (const agent of [
			{ ownerHostSessionId: "session-1" },
			{ serviceBindingPrincipal: "mcp-edge" as const },
		])
			await rejects(
				client("org-1", { user, ...agent }).setRunnerPolicy({
					expectedRevision: 1,
					policy: machineWritesOff,
				}),
				"FORBIDDEN",
			);
		const adminRevision = await owner.setRunnerPolicy({
			expectedRevision: 1,
			policy: machineWritesOff,
		});
		expect(adminRevision.updatedBy).toBe("admin-id");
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
		const retryId = "key/aws-bedrock-0b6f6c1e-5d1c-4f43-9e0a-3f1d8f6a7c21";
		const retried = (secretRef: string) => ({
			...withKey,
			providers: { ...withKey.providers, [retryId]: bedrockKey(secretRef) },
		});
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([newRevision]);
		await owner.setRunnerPolicy({
			expectedRevision: 3,
			policy: retried("PROVIDER_0B6F6C1E5D1C4F439E0A3F1D8F6A7C21_KEY"),
		});
		await rejects(
			owner.setRunnerPolicy({
				expectedRevision: 3,
				policy: retried(addedKey.apiKey.secretRef),
			}),
			"FORBIDDEN",
		);
	});

	it("lets a signed-in admin change only the lead and keeps it out of legacy policy reads", async () => {
		asRole("admin");
		const admin = settingsClient(postgres);
		const temporaryPaceLead = {
			extraPercent: 15,
			endsAt: "2026-12-31T06:00:00Z",
		};
		const policy = {
			...platformRunnerPolicy,
			routing: { ...platformRunnerPolicy.routing, temporaryPaceLead },
		};
		await rejects(
			admin.setRunnerPolicy({
				expectedRevision: 0,
				policy: {
					...policy,
					routing: { ...policy.routing, paceReservePercent: { codex: 0 } },
				},
			}),
			"FORBIDDEN",
		);
		await rejects(
			client("org-1", {
				...settingsContext(postgres),
				ownerHostSessionId: "session-1",
			}).setRunnerPolicy({ expectedRevision: 0, policy }),
			"FORBIDDEN",
		);
		const saved = await admin.setRunnerPolicy({ expectedRevision: 0, policy });
		runnerPolicy.readCurrentRunnerPolicy.mockResolvedValue(saved);
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([saved]);
		expect(
			(await admin.getRunnerPolicy()).current?.policy.routing,
		).not.toHaveProperty("temporaryPaceLead");
		expect(
			(await admin.getRunnerPolicy({ includeTemporaryPaceLead: true })).current
				?.policy.routing.temporaryPaceLead,
		).toEqual(temporaryPaceLead);
		expect(
			(await admin.listRunnerPolicyRevisions({ limit: 1 })).revisions[0]?.policy
				.routing,
		).not.toHaveProperty("temporaryPaceLead");
		expect(
			(
				await admin.listRunnerPolicyRevisions({
					limit: 1,
					includeTemporaryPaceLead: true,
				})
			).revisions[0]?.policy.routing.temporaryPaceLead,
		).toEqual(temporaryPaceLead);
		const legacy = await admin.setRunnerPolicy({
			expectedRevision: 1,
			policy: { ...platformRunnerPolicy, machineWriteMode: "off" },
		});
		expect(legacy.policy.routing).not.toHaveProperty("temporaryPaceLead");
		expect(
			runnerPolicy.appendRunnerPolicyRevision.mock.lastCall?.[1].policy.routing
				.temporaryPaceLead,
		).toEqual(temporaryPaceLead);
		const stopped = await admin.setRunnerPolicy({
			expectedRevision: 1,
			policy: {
				...policy,
				routing: { ...policy.routing, temporaryPaceLead: null },
			},
		});
		expect(stopped.policy.routing.temporaryPaceLead).toBeNull();
	});

	it("keeps computer limits when an older client saves, and out of older policy reads", async () => {
		asRole("owner");
		const owner = settingsClient(postgres);
		const computerLimits = { minFreeDiskGB: 50 };
		const personalUse = { maxReservePercent: 40 };
		const saved = await owner.setRunnerPolicy({
			expectedRevision: 0,
			policy: {
				...platformRunnerPolicy,
				computerLimits,
				routing: { ...platformRunnerPolicy.routing, personalUse },
			},
		});
		runnerPolicy.readCurrentRunnerPolicy.mockResolvedValue(saved);
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([saved]);
		const older = (await owner.getRunnerPolicy()).current!.policy;
		expect(older).not.toHaveProperty("computerLimits");
		expect(older.routing).not.toHaveProperty("personalUse");
		const newer = await owner.getRunnerPolicy({ includeLimits: true });
		expect(newer.current?.policy.computerLimits).toEqual(computerLimits);

		await owner.setRunnerPolicy({ expectedRevision: 1, policy: older });
		const stored =
			runnerPolicy.appendRunnerPolicyRevision.mock.lastCall?.[1].policy;
		expect(stored.computerLimits).toEqual(computerLimits);
		expect(stored.routing.personalUse).toEqual(personalUse);
	});

	it("lets an owner restore provider settings and refuses an administrator any change setRunnerPolicy would refuse", async () => {
		const owner = settingsClient(postgres);
		const restore = () =>
			owner.restoreRunnerProviders({ revision: 1, expectedRevision: 2 });
		const history = (earlier: object, later: object) =>
			runnerPolicy.listRunnerPolicyRevisions.mockImplementation(
				async (_db, _org, _limit, before) =>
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
			updatedBy: "owner-id",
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
		const limitedRevision = {
			revision: 2,
			policy: { ...platformRunnerPolicy, providers: { [keyId]: limited } },
		};
		history(earlier, limitedRevision);
		runnerPolicy.appendRunnerPolicyRevision.mockClear();
		asRole("admin");
		await rejects(restore(), "FORBIDDEN");
		history(
			{
				...earlier,
				policy: { ...earlier.policy, providers: { [keyId]: ownKey } },
			},
			limitedRevision,
		);
		await rejects(restore(), "FORBIDDEN");
		expect(runnerPolicy.appendRunnerPolicyRevision).not.toHaveBeenCalled();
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
		expect(newSecrets).toHaveLength(2);
		expect(newSecrets[0].name).toBe(
			(provider?.gateway as { keySecretRef?: string }).keySecretRef,
		);
		expect(
			await decryptSecret(MASTER_KEY, "org-1", newSecrets[0].encryptedValue),
		).toBe(openRouter!.key);
	});

	it("rejects an import over the gateway or model cap before writing anything", async () => {
		const admin = settingsClient(postgres);
		asRole("admin");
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

	it("lists the caller organization's routing revision and judges staleness by its heartbeat grace", async () => {
		mocks.getDispatcherHealthSettings.mockResolvedValue({
			reportStaleAfterSeconds: 300,
			currentRoutingRevision: 3,
		});
		const reader = client("org-1", {
			env: { ENVIRONMENT: "test", ...postgres } as CloudflareEnv,
		});
		await expect(reader.list()).resolves.toMatchObject({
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
		expect(mocks.listDispatcherHealthReports).toHaveBeenCalledWith(
			{},
			"org-1",
			"2026-10-29T10:05:00.000Z",
		);
		expect(mocks.getDispatcherHealthSettings).toHaveBeenCalledWith(
			{},
			"org-1",
			{ includeRoutingRevision: true },
		);
		mocks.getDispatcherHealthSettings.mockResolvedValue({
			reportStaleAfterSeconds: 600,
			currentRoutingRevision: 3,
		});
		expect((await reader.list({})).data[0]).toMatchObject({
			stale: false,
			staleAfterSeconds: 600,
		});
	});

	const duty = {
		id: "codex",
		kind: "service",
		state: "running",
		observedAt: NOW,
		lastRunAt: null,
		lastExitAt: null,
		lastExitCode: null,
		lastExecutor: null,
		restartsLastHour: 0,
		retryAt: null,
		lastProblem: null,
	} as const;

	it("gives plan readings, credit balances and key spend only to a caller with billing access whose answers stay private", async () => {
		const reading = {
			source: "test",
			observedAt: Date.parse(NOW),
			windows: [{ name: "Weekly", usedPercent: 27.31 }],
		};
		mocks.listDispatcherHealthReports.mockResolvedValue([
			{
				...row,
				duty: {
					...duty,
					planUsage: { codex: reading },
					providers: [
						{
							id: "codex",
							name: "Codex",
							connected: true,
							allowanceLeftPercent: 72.69,
							pace: {
								ahead: true,
								usedPercent: 27.31,
								allowedPercent: 20,
								reservePercent: 10,
							},
							planUsage: reading,
						},
					],
				},
			},
		]);
		const [providerId, provider] = Object.entries(
			platformRunnerPolicy.providers ?? {},
		)[0]!;
		const saved = {
			...platformRunnerPolicy,
			routing: {
				...platformRunnerPolicy.routing,
				startupCredits: {
					[providerId]: { balanceUsd: 412.77, expiresAt: "2027-10-30" },
				},
			},
			providers: {
				...platformRunnerPolicy.providers,
				[providerId]: {
					...provider,
					name: "Prepaid credits",
					creditPool: {
						originalUsd: 5000,
						expiresAt: "2027-10-30T10:10:00.000Z",
						balance: { asOf: NOW, remainingUsd: 412.77 },
					},
				},
			},
		};
		const revision = {
			revision: 1,
			policy: saved,
			reason: `Refreshed from provider billing. Prepaid credits: $412.77 left as of ${NOW}`,
			updatedBy: "owner-id",
			updatedAt: NOW,
		};
		runnerPolicy.readCurrentRunnerPolicy.mockResolvedValue(revision);
		runnerPolicy.listRunnerPolicyRevisions.mockResolvedValue([revision]);
		const figures = /27\.31|72\.69|412\.77/;
		const gateway = (scopes: string, caller: Record<string, string>) => ({
			authType: undefined,
			user: undefined,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": "org-1",
				"X-Tedix-Mcp-Tool-Id": "tedis__list_dispatcher_health",
				"X-Tedix-Tedi-Scopes": scopes,
				...caller,
			}),
		});
		const read = async (extra: Partial<BaseContext>) => {
			const caller = client("org-1", extra);
			return {
				health: JSON.stringify(await caller.list()),
				policy: JSON.stringify([
					await caller.getRunnerPolicy(),
					await caller.listRunnerPolicyRevisions({ limit: 5 }),
				]),
			};
		};

		for (const extra of [
			{ userRole: "member" },
			{ userRole: "owner", workspaceAgentTurnId: "turn-1" },
			gateway("* billing:read work:read", {
				"X-Tedix-Tedi-Id": "00000000-0000-4000-8000-000000000003",
			}),
		] as Partial<BaseContext>[]) {
			const { health, policy } = await read(extra);
			expect(health).toContain('"connected":true');
			expect(health).not.toMatch(figures);
			expect(policy).toContain("Prepaid credits");
			expect(policy).not.toMatch(figures);
			await rejects(
				client("org-1", extra).getProviderKeySpend({}),
				"FORBIDDEN",
			);
		}

		const owner = await read({ userRole: "owner" });
		expect(owner.health).toMatch(figures);
		expect(owner.policy).toMatch(figures);
		// Agents get no readings, whatever they were granted. A runner signs in
		// the same way and paces its routes by the owner's startup credits, so
		// the current policy keeps those and nothing else.
		const agent = {
			"X-Tedix-Caller-Type": "mcp-edge-external-agent",
			"X-Tedix-External-Agent-Principal-Id":
				"00000000-0000-4000-8000-000000000004",
			"X-Tedix-External-Agent-Session-Id":
				"00000000-0000-4000-8000-000000000005",
			"X-Tedix-External-Agent-Client-Record-Id": "client-1",
		};
		for (const scopes of ["work:read", "work:read billing:read"]) {
			const runner = client("org-1", gateway(scopes, agent));
			expect(JSON.stringify(await runner.list())).not.toMatch(figures);
			expect(
				JSON.stringify(await runner.listRunnerPolicyRevisions({ limit: 5 })),
			).not.toMatch(figures);
			const { current } = await runner.getRunnerPolicy();
			const { startupCredits, ...routing } = current!.policy.routing!;
			expect(startupCredits).toEqual(saved.routing.startupCredits);
			expect(
				JSON.stringify({ ...current, policy: { ...current!.policy, routing } }),
			).not.toMatch(figures);
		}

		// An owner's chat that saves the policy it read must not drop the credits.
		const ownerAgent = client("org-1", {
			userRole: "owner",
			workspaceAgentTurnId: "turn-1",
		});
		const { current } = await ownerAgent.getRunnerPolicy();
		runnerPolicy.appendRunnerPolicyRevision.mockClear();
		asRole("owner");
		const written = await ownerAgent.setRunnerPolicy({
			expectedRevision: 1,
			policy: current!.policy,
			reason: "Synthetic save",
		});
		expect(JSON.stringify(written)).not.toMatch(figures);
		const stored =
			runnerPolicy.appendRunnerPolicyRevision.mock.calls[0]![1].policy;
		expect(stored.providers[providerId].creditPool).toEqual(
			saved.providers[providerId]!.creditPool,
		);
		expect(stored.routing.startupCredits).toEqual(saved.routing.startupCredits);
	});

	it("stores a lane's reasons without the plan share they quote", async () => {
		await client().report({
			...laneReport,
			topReason: { reason: "codex: 8% remaining", count: 1 },
			duty: {
				...duty,
				lastProblem: "Weekly 92.5% used",
				skips: {
					observedAt: NOW,
					entries: [
						{
							workItemId: "11111111-1111-4111-8111-111111111111",
							reason: "claude: 3 % remaining",
							since: NOW,
						},
					],
				},
			},
		});
		const stored = JSON.stringify(
			mocks.upsertDispatcherHealthReport.mock.calls[0]?.[1],
		);
		expect(stored).toContain("codex: …% remaining");
		expect(stored).toContain("claude: …% remaining");
		expect(stored).not.toMatch(/\d\s?%/);
	});

	it("lists reporting lanes and recent outages while omitting historical snapshots", async () => {
		const db = await testDb();
		const queries = await vi.importActual<
			typeof import("@tedix/db/queries/work-items/dispatcher-health-reports")
		>("@tedix/db/queries/work-items/dispatcher-health-reports");
		mocks.listDispatcherHealthReports.mockImplementation(
			queries.listDispatcherHealthReports,
		);
		mocks.upsertDispatcherHealthReport.mockImplementation(
			queries.upsertDispatcherHealthReport,
		);
		const reader = client("org-1", {
			db,
			env: { ENVIRONMENT: "test", ...postgres } as CloudflareEnv,
		});
		const historical = {
			...row,
			reportedAt: "2026-09-01T10:10:00.000Z",
			observedAt: "2026-09-01T10:10:00.000Z",
		};
		await queries.upsertDispatcherHealthReport(db, {
			...historical,
			lane: "old",
		});
		await queries.upsertDispatcherHealthReport(db, {
			...historical,
			reporterId: "old-host",
		});
		await queries.upsertDispatcherHealthReport(db, {
			...row,
			lane: "recent-outage",
		});
		await reader.report({ ...laneReport, running: true, observedAt: NOW });
		await reader.report({
			...laneReport,
			executor: "t3",
			lane: "t3",
			running: true,
		});

		expect((await reader.list()).data).toMatchObject([
			{
				executor: "codex",
				lane: "primary",
				running: true,
				stale: false,
				retired: false,
			},
			{ executor: "codex", lane: "recent-outage", stale: true, retired: true },
			{
				executor: "t3",
				lane: "t3",
				running: true,
				stale: false,
				retired: false,
			},
		]);
	});

	it("scopes supervisor activity and filters routing decisions before applying the limit", async () => {
		const db = await testDb();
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

		await insertRoutingDecision(db, {
			...decision,
			organizationId: "org-2",
			id: "other-tenant",
			workItemId,
			createdAt: NOW,
		});
		const deployments = vi.spyOn(workEvents, "listLiveWorkDeployments");
		try {
			const { routing } = await client("org-1", { db }).getSupervisorActivity({
				since: "2026-10-30T09:00:00Z",
			});
			expect(routing).toMatchObject([
				{ id: "in-window", workItemId, at: since },
			]);
			expect(deployments).toHaveBeenCalledWith(db, "org-1", since, NOW);
		} finally {
			deployments.mockRestore();
		}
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

	it("shows a read-only tedi the latest failed admission alongside an older success and current hold", async () => {
		const attemptId = "55555555-5555-4555-8555-555555555555";
		const snapshot = report();
		const startedAt = "2026-10-30T10:04:00.000Z";
		mocks.listDispatcherHealthReports.mockResolvedValue([
			{
				...snapshot,
				lastAdmissionAt: startedAt,
				duty: {
					...snapshot.duty,
					latestAdmission: { attemptId, workItemId: own },
					dispatcherHoldReason: "At capacity",
				},
			},
			{
				...snapshot,
				lane: "other-lane",
				duty: {
					...snapshot.duty,
					latestAdmission: { attemptId, workItemId: own },
				},
			},
		]);
		const canonicalAttempt = {
			attemptId,
			workItemId: own,
			startedAt,
			finishedAt: NOW,
			runtimeState: "finished",
			outcome: "failed",
		};
		mocks.listDispatcherAdmissionReferences.mockResolvedValue([
			{
				...canonicalAttempt,
				reporterId: snapshot.reporterId,
				lane: snapshot.lane,
			},
		]);
		mocks.listDispatcherWorkReferences.mockResolvedValue([
			reference(own, "Retry build", "accepted"),
			reference(
				done,
				"Previous build",
				"completed",
				"2026-10-30T10:01:00.000Z",
			),
		]);

		const reader = client("org-1", {
			authType: "tedi",
			tediScopes: ["work:read"],
		});
		const result = await reader.list();
		expect(result.data[0]).toMatchObject({
			latestAdmittedAttempt: canonicalAttempt,
			duty: {
				dispatcherHoldReason: "At capacity",
				skips: { entries: [{ workItemId: own }] },
				activity: { lastCompleted: { id: done } },
			},
		});
		expect(result.data[0]?.duty).not.toHaveProperty("latestAdmission");
		expect(result.data[1]?.latestAdmittedAttempt).toBeNull();
		expect(mocks.listDispatcherAdmissionReferences).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				orgId: "org-1",
				attemptIds: new Set([attemptId]),
			}),
		);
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
			new Set([own, foreign, done, hosted]),
		);
	});

	it("does not hydrate Work referenced only by expired skips", async () => {
		const expired = report();
		const skipOnly = "55555555-5555-4555-8555-555555555555";
		expired.duty.skips.observedAt = row.observedAt;
		expired.duty.skips.entries[0]!.workItemId = skipOnly;
		mocks.listDispatcherHealthReports.mockResolvedValue([expired]);
		expect((await client().list()).data[0]!.duty!.skips).toBeUndefined();
		expect(mocks.listDispatcherWorkReferences).toHaveBeenCalledExactlyOnceWith(
			{},
			"org-1",
			new Set([own, foreign, done, hosted]),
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
