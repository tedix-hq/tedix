import { describe, expect, it } from "vite-plus/test";
import { scanAgentReadiness } from "./aeo-agent-readiness";

describe("scanAgentReadiness", () => {
	it("rejects an unsafe input before fetching it", async () => {
		const fetchImpl = (async () =>
			new Response("", { status: 200 })) as typeof fetch;
		await expect(
			scanAgentReadiness("https://127.0.0.1/secrets", "all", fetchImpl),
		).rejects.toThrow("Cannot connect to private networks");
	});
});
