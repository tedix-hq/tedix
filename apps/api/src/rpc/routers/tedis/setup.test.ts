import { call } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { apiKeyContext } from "../../test-context";
import { getSetupProcedure } from "./setup";

const mocks = vi.hoisted(() => ({
	tedi: vi.fn(),
	apps: vi.fn(),
	tools: vi.fn(),
	skills: vi.fn(),
	inventory: vi.fn(),
	managementClient: vi.fn(),
	fga: vi.fn(),
}));
vi.mock("@tedix/db/queries/tedi-reads", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById: mocks.tedi,
	getTediByIdForOrganization: async (db: unknown, id: string, org: string) => {
		const tedi = await mocks.tedi(db, id);
		return tedi?.organizationId === org ? tedi : null;
	},
}));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppsByOrganization: mocks.apps,
}));
vi.mock("@tedix/db/queries/tools/discovery", () => ({
	listSetupToolsForOrganization: mocks.tools,
}));
vi.mock("@tedix/db/queries/cognitive/skill-inventory", () => ({
	listAllSkillsForOrg: mocks.skills,
}));
vi.mock("../connections/read-connections-overview", () => ({
	readConnectionsOverview: mocks.inventory,
}));
vi.mock("@tedix/auth/client", async (original) => ({
	...(await original<typeof import("@tedix/auth/client")>()),
	getManagementClient: mocks.managementClient,
}));
const id = "11111111-1111-4111-8111-111111111111";
const context = () =>
	apiKeyContext({
		organizationId: "org-one",
		env: {
			DESCOPE_PROJECT_ID: "test-project",
			DESCOPE_MANAGEMENT_KEY: "test-only",
		} as unknown as CloudflareEnv,
		db: {} as BaseContext["db"],
		scopes: ["apps:read"],
	});
const invoke = () =>
	call(getSetupProcedure, { tediId: id }, { context: context() });

beforeEach(() => {
	vi.clearAllMocks();
	mocks.tedi.mockResolvedValue({
		id,
		organizationId: "org-one",
		descopeUserId: "worker-identity",
		tags: [],
		mcpCapabilityProfile: "standard",
	});
	mocks.apps.mockResolvedValue([
		{ id: "app-one", slug: "mail", name: "Mail", metadata: {} },
	]);
	mocks.tools.mockResolvedValue([
		{
			id: "read-mail",
			appId: "app-one",
			toolId: "read_mail",
			title: "Read mail",
			enabled: true,
			config: { auth: { type: "connection", connectionId: "mail" } },
		},
	]);
	mocks.skills.mockResolvedValue({ entries: [], total: 0 });
	mocks.managementClient.mockReturnValue({
		management: { fga: { check: mocks.fga } },
	});
	mocks.fga.mockImplementation(async (tuples) => ({
		ok: true,
		data: tuples.map((tuple: object) => ({ tuple, allowed: true })),
	}));
	mocks.inventory.mockResolvedValue({
		rows: [],
		hasMore: false,
		verificationComplete: true,
	});
});

describe("tedi setup read", () => {
	it("rejects foreign tedis before reading dependencies or credentials", async () => {
		mocks.tedi.mockResolvedValue({ id, organizationId: "org-other" });
		await expect(invoke()).rejects.toThrow();
		expect(mocks.apps).not.toHaveBeenCalled();
		expect(mocks.inventory).not.toHaveBeenCalled();
	});
	it("uses tenant setup for an unknown tool credential scope", async () => {
		mocks.tools.mockResolvedValueOnce([
			{
				id: "read-mail",
				appId: "app-one",
				toolId: "read_mail",
				title: "Read mail",
				enabled: true,
				config: {
					auth: {
						type: "connection",
						connectionId: "mail",
						credentialScope: "org",
					},
				},
			},
		]);
		const result = await invoke();
		expect(
			result.items.find((item) => item.kind === "connection"),
		).toMatchObject({
			id: "connection:mail:tenant:default:",
			state: "missing",
			href: "/admin/connections?connect=mail",
			capabilities: [
				{ id: "required-access", setupUrl: "/admin/connections?connect=mail" },
			],
		});
	});
	it("reads all skill pages and derives MCP tool requirements", async () => {
		mocks.fga.mockImplementation(async (tuples) => ({
			ok: true,
			data: tuples.map((tuple: object) => ({ tuple, allowed: false })),
		}));
		mocks.skills.mockImplementation(async (_db, _org, { offset }) => ({
			entries:
				offset === 0
					? Array.from({ length: 200 }, (_, i) => ({
							id: `skill-${i}`,
							title: "First page",
							slug: `first-${i}`,
							lifecycleState: "active",
						}))
					: [
							{
								id: "last-skill",
								title: "Inbox",
								slug: "inbox",
								lifecycleState: "active",
								mcpAppBindings: { mail: "app-one" },
								files: {
									"SKILL.md":
										"---\ncapabilities:\n  mcp:\n    mail: [read_mail, unbuilt]\n---\nInbox",
								},
							},
						],
			total: 201,
		}));
		const result = await invoke();
		expect(mocks.skills).toHaveBeenCalledTimes(2);
		expect(result.items).toContainEqual(
			expect.objectContaining({ id: "tool:read-mail", state: "ready" }),
		);
		expect(result.items).toContainEqual(
			expect.objectContaining({
				kind: "build",
				label: "Build still owed: mail.unbuilt",
			}),
		);
	});
	it("makes failed credential and assignment reads visible, without claiming absence", async () => {
		mocks.inventory.mockRejectedValue(new Error("unavailable"));
		mocks.fga.mockResolvedValue({ ok: false });
		mocks.skills.mockResolvedValue({
			entries: [
				{
					id: "skill",
					title: "Inbox",
					slug: "inbox",
					lifecycleState: "active",
					toolIds: ["read-mail"],
				},
			],
			total: 1,
		});
		const result = await invoke();
		expect(result.items).toContainEqual(
			expect.objectContaining({ kind: "connection", state: "needs_you" }),
		);
		expect(result.items).toContainEqual(
			expect.objectContaining({ id: "assignments", state: "needs_you" }),
		);
	});
	it("does not treat incomplete FGA responses as a complete assignment inventory", async () => {
		mocks.fga.mockResolvedValue({ ok: true, data: [] });
		expect((await invoke()).items).toContainEqual(
			expect.objectContaining({ id: "assignments", state: "needs_you" }),
		);
	});
	it("returns incomplete assignments when a later FGA batch hangs past the shared deadline", async () => {
		const { getManagementClient } =
			await vi.importActual<typeof import("@tedix/auth/client")>(
				"@tedix/auth/client",
			);
		mocks.managementClient.mockImplementationOnce(getManagementClient);
		mocks.apps.mockResolvedValue(
			Array.from({ length: 51 }, (_, index) => ({
				id: `app-${index}`,
				slug: `app-${index}`,
				name: `App ${index}`,
				metadata: {},
			})),
		);
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementationOnce(async (_url, init) => {
				const { tuples } = JSON.parse(String(init?.body));
				await new Promise((resolve) => setTimeout(resolve, 3_000));
				return Response.json({
					tuples: tuples.map((tuple: object) => ({ tuple, allowed: false })),
				});
			})
			.mockImplementation((_url, init) => {
				const signal = init?.signal;
				return new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				});
			});
		vi.useFakeTimers();
		vi.stubGlobal("fetch", fetch);
		try {
			const setup = invoke();
			await vi.advanceTimersByTimeAsync(3_000);
			expect(fetch).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await Promise.race([setup, Promise.resolve(null)])).toMatchObject({
				items: expect.arrayContaining([
					expect.objectContaining({ id: "assignments", state: "needs_you" }),
				]),
			});
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});
	it("includes app and aggregate connection defaults even when the app has no tool rows", async () => {
		mocks.tools.mockResolvedValue([]);
		mocks.apps.mockResolvedValue([
			{
				id: "app-one",
				slug: "mail",
				name: "Mail",
				metadata: {
					mcpConfig: {
						connectionProviderId: "mail",
						aggregateApps: [
							{ slug: "stock", connectionProviderId: "stock-key" },
						],
					},
				},
			},
		]);
		const result = await invoke();
		expect(
			result.items
				.filter((item) => item.kind === "connection")
				.map((item) => item.label)
				.sort(),
		).toEqual(["mail", "stock-key"]);
		expect(result.items.some((item) => item.kind === "tool")).toBe(false);
	});
});
