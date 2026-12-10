import { describe, expect, test } from "bun:test";
import { runProviderEventsCommand } from "./provider-events";
import type { NativeToolContext } from "./work";

const ID = "11111111-1111-4111-8111-111111111111";
const ENDPOINTS: Record<string, [string, string]> = {
	list_provider_event_subscriptions: ["providerEvents/list", "list"],
	get_provider_event_subscription: ["providerEvents/get", "get"],
	disable_provider_event_subscription: ["providerEvents/disable", "disable"],
	reconcile_provider_event_subscription: [
		"providerEvents/reconcile",
		"reconcile",
	],
};
const status = (overrides: Record<string, unknown> = {}) => ({
	id: ID,
	organizationId: "fictional-orchard",
	adapter: "github_webhook",
	providerId: "github",
	connectionInstanceId: null,
	resourceKey: "orchard/repo",
	mcpAppId: null,
	maxWakesPerHour: null,
	wakeWindowStartedAt: null,
	wakeWindowCount: 0,
	connectionScope: "tenant",
	personalOwnerUserId: null,
	workspaceId: null,
	workspaceResourceId: null,
	delegationId: null,
	executionToolId: null,
	resourceDelegationIds: [],
	tediId: "tedi",
	skillId: "skill",
	skillRevision: 1,
	deliveryMode: "push",
	status: "active",
	expiresAt: null,
	nextReconcileAt: "2026-12-10T12:00:00.000Z",
	lastNotificationAt: null,
	lastDispatchAt: null,
	lastError: "webhook timed out",
	createdAt: "2026-12-01T00:00:00.000Z",
	updatedAt: "2026-12-01T00:00:00.000Z",
	...overrides,
});

function fixture(
	verb: string[],
	handler?: (tool: string) => unknown,
	extra: Partial<{
		json: boolean;
		yes: boolean;
		confirm: () => Promise<boolean>;
	}> = {},
) {
	const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
	const freshness = {
		source: "orpc",
		sourceRef: "providerEvents",
		sourceHash: "h",
		syncedAt: "2026-12-10T12:00:00.000Z",
	};
	let current = "";
	const client = {
		getTimeoutMs: () => 10000,
		callToolWithDestructiveApproval: async () => {
			throw new Error("Unexpected approval");
		},
		callTool: async (name: string, input: Record<string, unknown>) => {
			calls.push({ name, input });
			if (name === "get_info")
				return {
					nativeContext: {
						version: 1,
						surface: "mcp-gateway",
						appId: "app",
						appSlug: "tedix",
						organizationId: "fictional-orchard",
						actor: { authType: "apiKey" },
						nativeTransportAvailable: true,
					},
					nativeCatalog: {
						status: "usable",
						search: {
							name: "configured_search",
							endpoint: "catalog/search",
							toolRowId: "r1",
							eligible: true,
							authorized: true,
							schemaFreshness: freshness,
						},
						describe: {
							name: "configured_describe",
							endpoint: "catalog/describe",
							toolRowId: "r2",
							eligible: true,
							authorized: true,
							schemaFreshness: freshness,
						},
					},
				};
			const entry = () => ENDPOINTS[current]!;
			const native = () => ({
				name: `tedix__${entry()[1]}`,
				endpoint: entry()[0],
				toolRowId: `row-${current}`,
				eligible: true,
				authorized: true,
				schemaFreshness: freshness,
			});
			if (name === "configured_search") {
				current =
					String(input.query ?? "")
						.split(".")
						.pop() ?? "";
				current =
					Object.keys(ENDPOINTS).find((key) =>
						JSON.stringify(input).includes(key),
					) ?? current;
				return {
					results: [
						{
							callable: `providerEvents.${current}`,
							authorized: true,
							native: native(),
							outputSchema: {
								type:
									current === "list_provider_event_subscriptions"
										? "array"
										: "object",
							},
						},
					],
				};
			}
			if (name === "configured_describe")
				return {
					callable: `providerEvents.${current}`,
					authorized: true,
					native: native(),
					schemaFreshness: freshness,
					parameters: { type: "object" },
					outputSchema: {
						type:
							current === "list_provider_event_subscriptions"
								? "array"
								: "object",
					},
				};
			if (name.startsWith("tedix__")) return handler?.(current);
			throw new Error(`Unexpected tool ${name}`);
		},
	} as NativeToolContext["client"];
	return {
		calls,
		ctx: {
			client,
			json: false,
			positionals: verb,
			workspace: "fixture",
			mcpUrl: "https://mcp.tedix.test/mcp",
			organizationId: "fictional-orchard",
			...extra,
		},
	};
}

async function capture<T>(run: () => Promise<T>) {
	const out: string[] = [];
	const err: string[] = [];
	const prior = { log: console.log, error: console.error };
	console.log = (text: string) => out.push(text);
	console.error = (text: string) => err.push(text);
	try {
		return { code: await run(), out, err };
	} finally {
		Object.assign(console, prior);
	}
}

describe("tedix events", () => {
	test("list prints each subscription with its health", async () => {
		const { ctx } = fixture(["list"], () => [status()]);
		const result = await capture(() => runProviderEventsCommand(ctx));
		expect(result.code).toBe(0);
		expect(result.out[0]).toBe("1 provider event subscriptions");
		expect(result.out.join("\n")).toContain("last error: webhook timed out");
	});
	test("show reads one subscription by ID", async () => {
		const { ctx, calls } = fixture(["show", ID], () => status());
		const result = await capture(() => runProviderEventsCommand(ctx));
		expect(result.code).toBe(0);
		expect(result.out[0]).toContain(`${ID}  active  github_webhook`);
		expect(calls.at(-1)?.input).toEqual({ id: ID });
	});
	test("disable asks first and does nothing when declined", async () => {
		const { ctx, calls } = fixture(["disable", ID], () => status(), {
			confirm: async () => false,
		});
		const result = await capture(() => runProviderEventsCommand(ctx));
		expect(result.code).toBe(1);
		expect(calls.some((call) => call.name.startsWith("tedix__"))).toBe(false);
	});
	test("disable with --yes disables and prints the new status", async () => {
		const { ctx } = fixture(
			["disable", ID],
			() => status({ status: "disabled" }),
			{ yes: true },
		);
		const result = await capture(() => runProviderEventsCommand(ctx));
		expect(result.code).toBe(0);
		expect(result.out.join("\n")).toContain("disabled");
	});
	test("reports a not-found error with exit code 2", async () => {
		const { ctx } = fixture(["show", ID], () => {
			throw new Error("Provider event subscription not found");
		});
		const result = await capture(() => runProviderEventsCommand(ctx));
		expect(result.code).toBe(2);
		expect(result.err.join("\n")).toContain("not found");
	});
	test("--json prints the parsed response", async () => {
		const { ctx } = fixture(["list"], () => [status()], { json: true });
		const result = await capture(() => runProviderEventsCommand(ctx));
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out[0]!)[0].id).toBe(ID);
	});
});
