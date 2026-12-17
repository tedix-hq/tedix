import { expect, test } from "bun:test";
import { InkReplBridge } from "./ink-bridge";
import type { ReplState } from "./ink-repl-types";

test("a rejected Escape cancel reports the run and keeps it pending", async () => {
	const homeRunId = "foreground-run-id";
	const bridge = new InkReplBridge({
		getRegistryCount: () => 1,
		getRegistryList: () => [{ homeRunId, label: "Research", startedAt: 1 }],
		waitAll: async () => {},
		dispatch: async () => "dispatched",
		getPanelStates: () => [],
		cancel: async () => {
			throw new Error("cancel unavailable");
		},
	});
	const updates: ReplState[] = [];
	bridge.onUpdate((state) => updates.push(state));

	try {
		await bridge.dispatch("Research");
		await bridge.interruptForeground();

		const lastUpdate = updates.at(-1);
		expect(lastUpdate?.pendingCommits).toEqual([
			expect.objectContaining({
				speaker: "error",
				lines: [expect.stringContaining(`/cancel ${homeRunId}`)],
			}),
		]);
		expect(lastUpdate?.lifecycle).toBe("contacting_home");
	} finally {
		bridge.stop();
	}
});
