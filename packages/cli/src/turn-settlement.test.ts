import { expect, spyOn, test } from "bun:test";
import { StatusSpinner } from "./activity";
import { TedixHomeClient } from "./home-client";
import { parseOptions } from "./options";
import { waitForSettlement } from "./turn-settlement";

test("settlement retries a failed approval read and returns the hydrated run", async () => {
	const client = new TedixHomeClient({
		url: "https://gateway.example.com/mcp",
		headers: {},
	});
	const homeRunId = "approval-run";
	const timestamp = "2026-01-01T00:00:00.000Z";
	const poll = spyOn(client, "getTask").mockResolvedValue({
		taskId: homeRunId,
		status: "input_required",
		createdAt: timestamp,
		lastUpdatedAt: timestamp,
		ttlMs: null,
	});
	const readRun = spyOn(client, "readHomeRun")
		.mockRejectedValueOnce(new Error("connection closed"))
		.mockResolvedValueOnce({
			run: {
				id: homeRunId,
				status: "requires_approval",
				conversationId: "home:cli:test",
			},
			assistantMessage: { content: "Approval required." },
		});
	spyOn(client, "readHomeRunEvents").mockResolvedValue({
		events: [],
		nextOffset: "0",
		upToDate: true,
		closed: true,
	});

	const color = { enabled: false };
	const options = {
		...parseOptions(["ask", "hello"]).options,
		pollIntervalMs: 1,
	};
	const summary = await waitForSettlement(
		client,
		homeRunId,
		{ homeRunId, status: "running", assistantText: "" },
		options,
		color,
		new StatusSpinner({ animate: false, quiet: true, color }),
	);
	expect(summary).toMatchObject({
		homeRunId,
		status: "requires_approval",
		conversationId: "home:cli:test",
		assistantText: "Approval required.",
	});
	expect(poll).toHaveBeenCalledTimes(2);
	expect(readRun).toHaveBeenCalledTimes(2);
});
