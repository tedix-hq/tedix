import { expect, it } from "vite-plus/test";
import { WORK_ITEM_TOOLS } from "./aggregate-tedis-work-items";

it("tells MCP callers to stop after a stale Attempt heartbeat conflict", () => {
	const heartbeat = WORK_ITEM_TOOLS.find(
		({ name }) => name === "heartbeat_work_attempt",
	);

	expect(heartbeat?.description).toContain("lease");
	expect(heartbeat?.description).toContain("CONFLICT (STALE_ATTEMPT)");
	expect(heartbeat?.description).toContain("stop this run immediately");
	expect(heartbeat?.description).toContain("never call this heartbeat again");
	expect(heartbeat?.description).toContain(
		"Read the Work Item before requesting a new Attempt",
	);
});
