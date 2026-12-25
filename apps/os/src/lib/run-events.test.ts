import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { expect, test } from "vite-plus/test";
import {
	runEventConnection,
	runEventDelivery,
	runFollowers,
} from "./run-events";

type Trigger = Parameters<typeof runFollowers>[0][number];

const trigger = (overrides: Partial<Trigger>) =>
	({
		adapter: "mcp_events",
		providerId: "app",
		resourceKey: "thread.run_settled",
		eventArguments: {},
		status: "active",
		lastNotificationAt: null,
		lastDispatchAt: null,
		...overrides,
	}) as Trigger;
const delivery = (...triggers: Trigger[]) =>
	runEventDelivery(runFollowers(triggers, "app", "thread.run_settled"), "Ada");
const at = "2026-01-02T03:04:05.000Z";

test("says not set up until a real finished run was passed on", () => {
	for (const state of [
		delivery(),
		delivery(trigger({})),
		delivery(trigger({ lastNotificationAt: at })),
		// A wake without any event is a check, not a finished run.
		delivery(trigger({ lastDispatchAt: at })),
		delivery(trigger({ status: "error" })),
	]) {
		expect(state.text).toMatch(/^not set up/);
		expect(state.done).toBeUndefined();
	}
	const passed = { lastNotificationAt: at, lastDispatchAt: at };
	expect(delivery(trigger(passed))).toMatchObject({ done: true });
	expect(delivery(trigger(passed)).text).toContain("passed to Ada");
	const stopped = delivery(trigger({ ...passed, status: "error" }));
	expect(stopped.text).toContain("stopped by an error");
	expect(stopped.done).toBeUndefined();
});

test("another service, event, watch or a switched-off trigger proves nothing", () => {
	for (const other of [
		{ providerId: "other" },
		{ resourceKey: "thread.created" },
		{ status: "disabled" as const },
		{ eventArguments: { threadIds: ["one"] } },
		{ wakeOnce: true },
	])
		expect(
			delivery(
				trigger({ lastNotificationAt: at, lastDispatchAt: at, ...other }),
			).text,
		).toContain("No tedi follows");
});

test("only a named account counts as signed in for events", () => {
	const row = (connectionInstanceId?: string) =>
		({
			connectionInstanceId,
			accountState: "connected",
			connection: { status: "connected" },
		}) as unknown as ConnectionInventoryRow;
	expect(runEventConnection([row()]).done).toBeUndefined();
	expect(runEventConnection([row(), row("a")]).accountId).toBe("a");
	expect(runEventConnection([row("a"), row("b")], "b").accountId).toBe("b");
});
