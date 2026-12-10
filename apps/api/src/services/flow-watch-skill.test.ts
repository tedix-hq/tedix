import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WATCH_WORKFLOW_SOURCE } from "./flow-watch-skill";

function runWatch(
	params: Record<string, unknown>,
	reads: Array<Record<string, unknown> | Error>,
) {
	const module = new Function(
		WATCH_WORKFLOW_SOURCE.replace("export default", "return"),
	)() as {
		run: (event: unknown, step: unknown, env: unknown) => Promise<unknown>;
	};
	let now = Date.parse("2026-11-22T12:00:00.000Z");
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const sleeps: number[] = [];
	let checks = 0;
	const step = {
		do: async (_name: string, _config: unknown, fn: () => Promise<unknown>) =>
			fn(),
		sleep: async (_name: string, ms: number) => {
			sleeps.push(ms);
			now += ms;
		},
	};
	const env = {
		MCP: {
			tedi: {
				check_work_item_watch: async () => {
					const next = reads[Math.min(checks++, reads.length - 1)]!;
					if (next instanceof Error) throw next;
					return next;
				},
			},
		},
	};
	return {
		result: module.run(
			{
				payload: {
					workItemId: "w1",
					until: { path: "disposition", in: ["completed"] },
					everySeconds: 15,
					maxChecks: 10,
					deadlineAt: "2026-11-22T12:01:00.000Z",
					...params,
				},
			},
			step,
			env,
		),
		sleeps,
		checkCount: () => checks,
	};
}

const item = (disposition: string) => ({
	workItemId: "w1",
	disposition,
	updatedAt: "2026-11-22T12:00:00.000Z",
	title: "never leaves the step",
});

describe("watch workflow source", () => {
	afterEach(() => vi.restoreAllMocks());

	it("stops at once when the starter's access is revoked", async () => {
		const run = runWatch({}, [
			item("accepted"),
			new Error(
				"FORBIDDEN: ACCESS_REVOKED: the watch's starter can no longer read Work",
			),
		]);
		await expect(run.result).resolves.toMatchObject({
			outcome: "check_failed",
			checks: 2,
			status: { disposition: "accepted" },
		});
	});
});
