import "@tedix/db/test/register-mocked-d1-client";
import {
	afterEach,
	beforeEach,
	describe,
	it,
	expect,
	vi,
} from "vite-plus/test";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { calendarCoordinatorContractRouter } from "./calendar-coordinator";
import { ConfigureCalendarsInputSchema } from "@tedix/api-contract/schemas/calendar-coordinator";
import {
	calendarOwnerUser,
	resolveCalendarAdapter,
} from "../../services/calendar-coordinator/credentials";
import {
	installCalendarMonitoring,
	calendarMonitoringStatus,
	resolveCalendarRoutes,
} from "../../services/calendar-coordinator/state";
import type {
	CalendarRoute,
	Configuration,
} from "../../services/calendar-coordinator/types";
import type { BaseContext } from "../orpc";

const id = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
const selection = {
	adapter: "google",
	providerId: "google-calendar",
	connectionScope: "user",
	connectionInstanceId: id,
} as const;
const firstCalendar: CalendarRoute = {
	...selection,
	key: "a",
	calendarId: "a",
	workspaceResourceId: id,
};
const secondCalendar: CalendarRoute = {
	...firstCalendar,
	key: "b",
	calendarId: "b",
	workspaceResourceId: secondId,
};
const base = {
	workspaceId: id,
	expectedRevision: 0,
	tediId: id,
	skillId: id,
	skillRevision: 1,
	timeZone: "UTC",
	window: { start: "2026-10-01T00:00:00Z", end: "2026-10-10T00:00:00Z" },
	calendars: [firstCalendar, secondCalendar],
};
const config: Configuration = {
	...base,
	id,
	organizationId: id,
	ownerUserId: "owner",
	revision: 1,
	mode: "preview",
	actions: [],
};

function ownerContext(permissions = ["os:read"]) {
	return {
		authType: "user",
		user: { sub: "owner", permissions },
		organizationId: id,
		headers: new Headers(),
		env: {},
		db: {},
	} as BaseContext;
}

describe("calendar setup boundary", () => {
	it.each([
		[
			"named account",
			{ connectionInstanceId: undefined },
			"connectionInstanceId",
		],
		[
			"canonical workspace resource",
			{ workspaceResourceId: undefined },
			"workspaceResourceId",
		],
		[
			"distinct selection",
			{ calendarId: firstCalendar.calendarId },
			"selections must be distinct",
		],
		[
			"distinct physical calendar across accounts",
			{ calendarId: firstCalendar.calendarId, connectionInstanceId: secondId },
			"cannot be selected through multiple accounts",
		],
	])("requires a %s", (_requirement, change, issue) => {
		expect(() =>
			ConfigureCalendarsInputSchema.parse({
				...base,
				calendars: [firstCalendar, { ...secondCalendar, ...change }],
			}),
		).toThrow(issue);
	});
	it("rejects API key, standalone tedi and service-binding impersonation for personal interactive access", () => {
		for (const authType of ["tedi", "apikey", "service-binding", "m2m"])
			expect(() =>
				calendarOwnerUser({ authType, user: { sub: "owner" } } as BaseContext),
			).toThrow("signed-in");
	});
	it("returns 400 for an unknown time zone before resolving calendar routes", async () => {
		const handler = new RPCHandler(calendarCoordinatorContractRouter);
		const result = await handler.handle(
			new Request("https://api.example.test/rpc/configure", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: { ...base, timeZone: "Mars/Olympus" } }),
			}),
			{
				prefix: "/rpc",
				context: ownerContext(["os:read", "os:author", "os:run"]),
			},
		);
		expect(result.response?.status).toBe(400);
		await expect(result.response?.json()).resolves.toMatchObject({
			json: { code: "BAD_REQUEST", message: "Unknown time zone" },
		});
		expect(mocks.resource).not.toHaveBeenCalled();
	});
});

const mocks = vi.hoisted(() => ({
	providers: vi.fn(),
	instances: vi.fn(),
	instance: vi.fn(),
	personal: vi.fn(),
	tenant: vi.fn(),
	register: vi.fn(),
	disable: vi.fn(),
	subscription: vi.fn(),
	delegation: vi.fn(),
	resource: vi.fn(),
}));
vi.mock("@tedix/db/query-client", () => ({
	createDbQueryClient: () => ({}),
}));
vi.mock("@tedix/db/queries/os-workspaces/resources", () => ({
	getOsWorkspaceResourceCopy: mocks.resource,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: async () => ({ status: "active" }),
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntry: async () => ({
		tediId: id,
		revision: 1,
		lifecycleState: "active",
		files: { "scripts/workflow.ts": "export default {}" },
	}),
}));
vi.mock("./workspace-guards", () => ({
	requireWorkspace: async () => ({ status: "active" }),
}));
vi.mock("@tedix/db/queries/connection-providers", () => ({
	listConnectionProviders: mocks.providers,
}));
vi.mock("@tedix/db/queries/connection-instances", () => ({
	listConnectionInstances: mocks.instances,
	getConnectionInstance: mocks.instance,
}));
vi.mock("@tedix/auth/named-connection-tokens", () => ({
	fetchPersonalConnectionToken: mocks.personal,
	fetchNamedTenantConnectionToken: mocks.tenant,
}));
vi.mock("../../services/provider-events/subscriptions", () => ({
	registerSubscription: mocks.register,
	disableSubscription: mocks.disable,
}));
vi.mock("../../services/provider-events/subscription-status", () => ({
	loadSubscription: mocks.subscription,
	statusProjection: (row: unknown) => row,
}));
vi.mock("../../services/personal-resource-delegation-run", () => ({
	authorizePersonalResourceDelegation: mocks.delegation,
}));

const instance = { id, tokenIds: ["token"], tokenSub: "verified-subject" };
const token = {
	id: "token",
	accessToken: "secret",
	tokenSub: instance.tokenSub,
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.providers.mockResolvedValue([
		{ id: "google-calendar", descopeAppId: "google-calendar" },
	]);
	mocks.instances.mockResolvedValue([
		{
			...instance,
			providerId: selection.providerId,
			label: "Sample Person",
		},
	]);
	mocks.instance.mockResolvedValue(instance);
	mocks.personal.mockResolvedValue(token);
});

afterEach(() => vi.restoreAllMocks());

describe("exact calendar accounts", () => {
	it("rejects unknown or read-only canonical calendar ACLs before credential resolution", async () => {
		for (const providerAccess of [
			null,
			{ canRead: false, canWrite: true },
			{ canRead: true, canWrite: false },
		]) {
			mocks.resource.mockResolvedValue({
				status: "active",
				resourceType: "calendar",
				providerId: firstCalendar.providerId,
				providerResourceId: firstCalendar.calendarId,
				connectionScope: "user",
				personalOwnerUserId: "owner",
				connectionInstanceId: id,
				providerAccess,
				metadata: { canWrite: true },
			});
			await expect(
				resolveCalendarRoutes(ownerContext(), config),
			).rejects.toThrow("verified provider read and blocker-write access");
		}
		expect(mocks.instances).not.toHaveBeenCalled();
	});
	it("classifies from canonical provider inventory and keeps editable label separate from verified subject", async () => {
		const client = createRouterClient(calendarCoordinatorContractRouter, {
			context: ownerContext(),
		});
		await expect(client.supportedAccounts({ scope: "user" })).resolves.toEqual([
			{
				...selection,
				instanceLabel: "Sample Person",
				accountSubject: "verified-subject",
			},
		]);
	});
	it.each([
		{
			state: "an unavailable account",
			setup: () => mocks.instances.mockResolvedValue([]),
			code: "NOT_FOUND",
			message: "Calendar account is unavailable",
			readsVault: false,
		},
		{
			state: "an unverified account",
			setup: () =>
				mocks.instance.mockResolvedValue({ ...instance, tokenSub: null }),
			code: "CONFLICT",
			message: "needs identity verification",
			readsVault: false,
		},
		{
			state: "a changed credential subject",
			setup: () =>
				mocks.personal.mockResolvedValue({
					...token,
					tokenSub: "other-subject",
				}),
			code: "CONFLICT",
			message: "credential identity changed",
			readsVault: true,
		},
		{
			state: "an account that needs reconnection",
			setup: () =>
				mocks.personal.mockResolvedValue({ ...token, reconnectNeeded: true }),
			code: "CONFLICT",
			message: "needs to be reconnected",
			readsVault: true,
		},
	])(
		"does not read provider calendars for $state",
		async ({ setup, code, message, readsVault }) => {
			setup();
			const providerRead = vi
				.spyOn(globalThis, "fetch")
				.mockRejectedValue(new Error("Unexpected provider request"));
			const context = ownerContext();
			const client = createRouterClient(calendarCoordinatorContractRouter, {
				context,
			});
			await expect(client.listCalendars(selection)).rejects.toMatchObject({
				code,
				message: expect.stringContaining(message),
			});
			if (readsVault) {
				expect(mocks.instance).toHaveBeenCalledWith(
					context.db,
					{ userId: "owner" },
					id,
					selection.providerId,
				);
				expect(mocks.personal).toHaveBeenCalledWith(
					context.env,
					expect.objectContaining({
						userId: "owner",
						externalIdentifier: `tedix_${id}`,
					}),
				);
			} else {
				expect(mocks.personal).not.toHaveBeenCalled();
			}
			expect(mocks.tenant).not.toHaveBeenCalled();
			expect(providerRead).not.toHaveBeenCalled();
		},
	);
});

describe("calendar monitoring", () => {
	it("rolls back every partial provider registration in the coordinator's organization when a disable fails", async () => {
		mocks.register
			.mockResolvedValueOnce({
				id: "one",
				status: "active",
				deliveryMode: "poll",
			})
			.mockResolvedValueOnce({ id: "two", status: "error" });
		mocks.disable.mockRejectedValueOnce(new Error("disable failed"));
		vi.spyOn(console, "error").mockImplementation(() => {});
		const context = ownerContext();
		await expect(
			installCalendarMonitoring(context, {
				...config,
				calendars: config.calendars.map((route) => ({
					...route,
					connectionScope: "tenant",
				})),
			}),
		).rejects.toThrow("activation remains disabled");
		expect(mocks.disable.mock.calls).toEqual([
			[context, config.organizationId, "one"],
			[context, config.organizationId, "two"],
		]);
	});
	it("reports an expired watch as needs attention even when configuration is active", async () => {
		mocks.subscription.mockResolvedValue({
			id: "one",
			status: "active",
			deliveryMode: "push",
			expiresAt: "2000-01-01T00:00:00Z",
		});
		await expect(
			calendarMonitoringStatus(ownerContext(), {
				...config,
				mode: "active",
				subscriptionIds: ["one"],
			}),
		).resolves.toMatchObject({ monitoring: "needs_attention" });
	});
	it("binds both selected consents to each personal monitoring trigger", async () => {
		mocks.register.mockResolvedValue({
			id: "watch",
			status: "active",
			deliveryMode: "poll",
		});
		await installCalendarMonitoring(ownerContext(), {
			...config,
			calendars: [
				{ ...firstCalendar, delegationId: id },
				{ ...secondCalendar, delegationId: secondId },
			],
		});
		expect(
			mocks.register.mock.calls.map(([, , registration]) => registration),
		).toEqual(
			[id, secondId].map((resourceId) =>
				expect.objectContaining({
					connectionScope: "user",
					resourceDelegationIds: [id, secondId],
					personalDelegation: {
						workspaceId: id,
						resourceId,
						delegationId: resourceId,
						toolId: "reconcile_calendar_subscription",
					},
				}),
			),
		);
	});
	it("rejects a missing destination consent before registering any subscription", async () => {
		await expect(
			installCalendarMonitoring(ownerContext(), {
				...config,
				calendars: [{ ...firstCalendar, delegationId: id }, secondCalendar],
			}),
		).rejects.toThrow("subscribe consent");
		expect(mocks.register).not.toHaveBeenCalled();
	});
});

describe("delegated coordinator credentials", () => {
	const route = { ...firstCalendar, delegationId: id };
	const scopes = [
		"https://www.googleapis.com/auth/calendar.events",
		"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
	];
	const grant = {
		ownerUserId: config.ownerUserId,
		connectionInstanceId: id,
		approvedTokenIds: [token.id],
		delegation: { accountSubject: token.tokenSub, requiredScopes: scopes },
	};
	const worker = {
		authType: "service-binding",
		organizationId: id,
		tediId: id,
		db: {},
		env: {},
		headers: new Headers({
			"X-Tedix-Mcp-Tool-Id": "reconcile_calendar_subscription",
		}),
	} as BaseContext;

	beforeEach(() => {
		mocks.delegation.mockResolvedValue(grant);
		mocks.personal.mockResolvedValue({ ...token, scopes });
	});

	it("does not fall back to personal vault access without explicit delegation", async () => {
		await expect(
			resolveCalendarAdapter(worker, id, firstCalendar, true, config),
		).rejects.toThrow("explicit revocable delegation");
		expect(mocks.personal).not.toHaveBeenCalled();
	});
	it("authorizes the exact resource and restricts the adapter to it", async () => {
		const { adapter } = await resolveCalendarAdapter(
			worker,
			id,
			route,
			true,
			config,
		);
		expect(mocks.instances).not.toHaveBeenCalled();
		expect(mocks.delegation).toHaveBeenCalledWith(
			worker,
			expect.objectContaining({
				delegationId: id,
				resourceId: id,
				providerResourceId: "a",
				operation: "read",
				toolId: "reconcile_calendar_subscription",
				skillRevision: 1,
			}),
		);
		await expect(adapter.listCalendars()).rejects.toThrow(
			"not a selected resource",
		);
		await expect(
			adapter.get({ ...route, calendarId: "other" }, "event"),
		).rejects.toThrow("differs from the delegated resource");
	});
	it("honors consent revoked during credential lookup", async () => {
		mocks.personal.mockImplementationOnce(async () => {
			mocks.delegation.mockRejectedValue(new Error("grant revoked"));
			return { ...token, scopes };
		});
		await expect(
			resolveCalendarAdapter(worker, id, route, true, config),
		).rejects.toThrow("revoked");
	});
	it("revalidates returned token against account grants changed during lookup", async () => {
		mocks.personal.mockImplementationOnce(async () => {
			mocks.delegation.mockResolvedValue({
				...grant,
				approvedTokenIds: ["replacement-token"],
			});
			return { ...token, scopes };
		});
		await expect(
			resolveCalendarAdapter(worker, id, route, true, config),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
