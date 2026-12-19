import { describe, expect, it } from "bun:test";
import type { DispatchItem } from "./lane-dispatch-projection";
import {
	type ProjectRunnerHost,
	projectRunnerExecutors,
} from "./runner-placement-filters";

describe("projectRunnerExecutors", () => {
	it("skips project runner filtering when the scope has no organization flag", () => {
		let reads = 0;
		const host = {
			options: { scope: ["--workspace", "connect"] },
			deps: {
				runners: () => {
					reads++;
					return [];
				},
			},
			ownerEnv: {},
		} as unknown as ProjectRunnerHost;
		const item = { projectId: "project-1" } as DispatchItem;
		expect(projectRunnerExecutors(item, host)).toBeUndefined();
		expect(reads).toBe(0);
	});
});
