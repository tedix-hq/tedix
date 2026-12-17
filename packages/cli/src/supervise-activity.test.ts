import { expect, spyOn, test } from "bun:test";
import { readSupervisorActivity } from "./supervise-activity";
import type { NativeToolContext } from "./work";
import * as native from "./work-native";

test("supervisor activity strips terminal escapes from text output", async () => {
	const id = "00000000-0000-4000-8000-000000000001";
	const timestamp = "2026-12-17T23:00:00Z";
	const call = spyOn(native, "callConfiguredNativeTool").mockResolvedValue({
		total: 1,
		recent: [{ id, liveAt: timestamp, title: "\u001b[31mDeployment\u001b[0m" }],
		routing: [
			{
				id,
				workItemId: id,
				at: timestamp,
				title: "\u001b[32mRouting\u001b[0m",
				decisionModel: "clef",
				executor: "\u001b[33mt3\u001b[0m",
				likelihood: 0.8,
			},
		],
	});
	try {
		const ctx = {
			client: {} as NativeToolContext["client"],
			workspace: "test",
		};
		expect(await readSupervisorActivity(ctx, false)).toBe(
			[
				"Live deployments today (1)",
				`  ${timestamp}  Deployment`,
				"",
				"Recent routing decisions (1)",
				`  ${timestamp}  Clef chose t3  Routing · 80% likelihood`,
			].join("\n"),
		);
	} finally {
		call.mockRestore();
	}
});
