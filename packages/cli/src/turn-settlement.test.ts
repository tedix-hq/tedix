import { expect, spyOn, test } from "bun:test";
import { StatusSpinner } from "./activity";
import { formatSendResult } from "./commands-run-result";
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
	spyOn(client, "getTask").mockResolvedValue({
		taskId: homeRunId,
		status: "input_required",
		createdAt: timestamp,
		lastUpdatedAt: timestamp,
		ttlMs: null,
	});
	spyOn(client, "readHomeRun")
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

	const json = formatSendResult(summary, { ...options, color, json: true });
	expect(json.exitCode).toBe(4);
	expect(JSON.parse(json.stdout.join("\n"))).toEqual(summary);
	expect(json.stderr.join("\n")).toContain(`tedix run ${homeRunId}`);

	const text = formatSendResult(summary, { ...options, color, json: false });
	expect(text.stdout.join("\n")).toContain(`tedix approve ${homeRunId}`);
});

test("settlement stops polling and returns a partial result", async () => {
	const client = new TedixHomeClient({
		url: "https://gateway.example.com/mcp",
		headers: {},
	});
	const homeRunId = "partial-run";
	const timestamp = "2026-01-01T00:00:00.000Z";
	const task = spyOn(client, "getTask").mockResolvedValue({
		taskId: homeRunId,
		status: "completed",
		createdAt: timestamp,
		lastUpdatedAt: timestamp,
		ttlMs: null,
	});
	spyOn(client, "readHomeRun").mockResolvedValue({
		run: {
			id: homeRunId,
			status: "partial",
			metadata: { childRunPreview: "Found two missing inputs." },
		},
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
	expect(task).toHaveBeenCalledTimes(1);
	expect(summary).toMatchObject({
		status: "partial",
		childRunPreview: "Found two missing inputs.",
	});
	expect(formatSendResult(summary, { color, json: true }).exitCode).toBe(2);
});
