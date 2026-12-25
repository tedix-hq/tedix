import { expect, test } from "vite-plus/test";
import { runEventDelivery } from "./run-events";

type Trigger = Parameters<typeof runEventDelivery>[0][number];

const trigger = (overrides: Partial<Trigger>) =>
	({
		adapter: "mcp_events",
		providerId: "app",
		resourceKey: "thread.run_settled",
		status: "active",
		lastNotificationAt: null,
		lastDispatchAt: null,
		...overrides,
	}) as Trigger;
const delivery = (...triggers: Trigger[]) =>
	runEventDelivery(triggers, "app", "thread.run_settled");
const at = "2026-01-02T03:04:05.000Z";

test("only a run that was passed on counts as delivered", () => {
	expect(delivery().done).toBeUndefined();
	expect(delivery(trigger({})).text).toContain("not confirmed");
	expect(delivery(trigger({})).done).toBe(false);
	const received = delivery(trigger({ lastNotificationAt: at }));
	expect(received.text).toContain("none was passed");
	expect(received.done).toBe(false);
	expect(
		delivery(trigger({ lastNotificationAt: at, lastDispatchAt: at })).done,
	).toBe(true);
	const stopped = delivery(trigger({ status: "error", lastDispatchAt: at }));
	expect(stopped.text).toContain("stopped by an error");
	expect(stopped.done).toBeUndefined();
});

test("another service, event or a switched-off trigger proves nothing", () => {
	for (const other of [
		{ providerId: "other" },
		{ resourceKey: "thread.created" },
		{ status: "disabled" as const },
	])
		expect(delivery(trigger({ lastDispatchAt: at, ...other })).text).toContain(
			"not set up",
		);
});
