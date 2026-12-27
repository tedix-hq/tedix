import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
	type ProviderEventsCommandContext,
	runProviderEventsCommand,
} from "./provider-events";
import * as native from "./work-native";

const id = "11111111-1111-4111-8111-111111111111";
const timestamp = "2026-12-27T00:00:00Z";
const subscription = {
	id,
	organizationId: "fixture-org",
	adapter: "google_calendar",
	providerId: "google",
	connectionInstanceId: null,
	resourceKey: "fixture-calendar",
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
	tediId: "fixture-tedi",
	skillId: "fixture-skill",
	skillRevision: 1,
	deliveryMode: "push",
	status: "active",
	expiresAt: null,
	nextReconcileAt: timestamp,
	lastNotificationAt: null,
	lastDispatchAt: null,
	lastError: null,
	createdAt: timestamp,
	updatedAt: timestamp,
};

function command(
	positionals: string[],
	options: Partial<Pick<ProviderEventsCommandContext, "json" | "confirm">> = {},
): ProviderEventsCommandContext {
	return {
		client: {} as ProviderEventsCommandContext["client"],
		workspace: "fixture",
		positionals,
		json: false,
		...options,
	};
}

afterEach(() => mock.restore());

test.each([false, true])("lists subscriptions with json=%s", async (json) => {
	const call = spyOn(native, "callConfiguredNativeTool").mockResolvedValue({
		data: [subscription],
	});
	const log = spyOn(console, "log").mockImplementation(() => {});
	const ctx = command(["list"], { json });

	expect(await runProviderEventsCommand(ctx)).toBe(0);
	expect(call.mock.calls).toEqual([
		[ctx, "connections.list_provider_event_subscriptions", {}],
	]);
	if (json) {
		expect(JSON.parse(log.mock.lastCall![0])).toEqual([subscription]);
	} else {
		expect(log).toHaveBeenCalledWith("1 provider event subscriptions");
		expect(log).toHaveBeenCalledWith(
			`${id}  active  google_calendar  fixture-calendar`,
		);
	}
});

test("shows the requested subscription and its health", async () => {
	const call = spyOn(native, "callConfiguredNativeTool").mockResolvedValue({
		...subscription,
		lastError: "Calendar is unavailable",
	});
	const log = spyOn(console, "log").mockImplementation(() => {});
	const ctx = command(["show", id]);

	expect(await runProviderEventsCommand(ctx)).toBe(0);
	expect(call.mock.calls).toEqual([
		[ctx, "connections.get_provider_event_subscription", { id }],
	]);
	expect(log).toHaveBeenCalledWith("  last error: Calendar is unavailable");
});

test("disables the requested subscription after confirmation", async () => {
	const call = spyOn(native, "callConfiguredNativeTool").mockResolvedValue({
		...subscription,
		status: "disabled",
	});
	const log = spyOn(console, "log").mockImplementation(() => {});
	const confirm = mock(async () => true);
	const ctx = command(["disable", id], { confirm });

	expect(await runProviderEventsCommand(ctx)).toBe(0);
	expect(confirm).toHaveBeenCalledTimes(1);
	expect(call.mock.calls).toEqual([
		[ctx, "connections.disable_provider_event_subscription", { id }],
	]);
	expect(log).toHaveBeenCalledWith("Disabled");
});

test("reports a missing subscription as an error", async () => {
	spyOn(native, "callConfiguredNativeTool").mockRejectedValue(
		Object.assign(new Error("Provider event subscription not found"), {
			code: "NOT_FOUND",
		}),
	);
	const error = spyOn(console, "error").mockImplementation(() => {});
	const log = spyOn(console, "log").mockImplementation(() => {});

	expect(await runProviderEventsCommand(command(["show", id]))).toBe(2);
	expect(error).toHaveBeenCalledWith("Provider event subscription not found");
	expect(log).not.toHaveBeenCalled();
});
