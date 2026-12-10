import { describe, expect, it, vi } from "vite-plus/test";
import { runFencedGraphProjectionWrite } from "./graph-projection-batch-execution";

describe("fenced graph projection write", () => {
	it("classifies a missing lease as coordination failure and skips Neo4j", async () => {
		const project = vi.fn(async () => undefined);
		const result = await runFencedGraphProjectionWrite({
			renewLease: async () => false,
			project,
		});

		expect(result).toEqual({ status: "lease_lost" });
		expect(project).not.toHaveBeenCalled();
	});
});
