import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../rpc/orpc";
import type { Subscription } from "./types";

const mocks = vi.hoisted(() => ({ ingest: vi.fn(), update: vi.fn() }));
vi.mock("./event-ingest", () => ({ ingestProviderEvent: mocks.ingest }));
vi.mock("@tedix/db/queries/provider-events", () => ({
	updateProviderEventSubscription: mocks.update,
}));
import {
	initializeNativeProviderPoll,
	pollNativeProviderEvents,
} from "./native-poll";

const context = { db: {} } as BaseContext;
const gmail = {
	id: "trigger",
	organizationId: "organization",
	adapter: "gmail_inbox",
	resourceKey: "INBOX",
} as Subscription;

beforeEach(() => {
	vi.resetAllMocks();
	mocks.ingest.mockResolvedValue("queued");
});

it("starts after the Gmail baseline and leaves a failed page available for retry", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ historyId: "10" }))
		.mockResolvedValueOnce(Response.json({ historyId: "12" }));
	const eventCursor = await initializeNativeProviderPoll(
		gmail,
		"token",
		request,
	);
	expect(eventCursor).toBe("10");
	expect(mocks.ingest).not.toHaveBeenCalled();
	const page = {
		nextPageToken: "page2",
		historyId: "20",
		history: [
			{
				id: "12",
				messagesAdded: [{ message: { id: "message", threadId: "thread" } }],
			},
		],
	};
	request.mockImplementation(async () => Response.json(page));
	mocks.ingest.mockRejectedValueOnce(new Error("queue unavailable"));
	const poll = () =>
		pollNativeProviderEvents(
			context,
			{ ...gmail, eventCursor },
			"token",
			"lease",
			request,
		);
	await expect(poll()).rejects.toThrow("queue unavailable");
	expect(mocks.update).not.toHaveBeenCalled();
	await expect(poll()).resolves.toEqual({ queued: 1, rateLimited: false });
	expect(mocks.ingest).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.anything(),
		{
			eventId: "message",
			data: { type: "new_email", id: "message", threadId: "thread" },
		},
		undefined,
		"lease",
	);
	expect(mocks.update).toHaveBeenCalledWith(
		context.db,
		gmail.organizationId,
		gmail.id,
		expect.objectContaining({ eventCursor: "12" }),
		"lease",
	);
	const url = request.mock.calls.at(-1)?.[0] as URL;
	expect(url.searchParams.get("startHistoryId")).toBe("10");
	expect(url.searchParams.get("labelId")).toBe("INBOX");
});

it("resumes Gmail after expired history without queuing older messages", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(new Response(null, { status: 404 }))
		.mockResolvedValueOnce(Response.json({ historyId: "20" }));
	const eventCursor = "10";
	mocks.update.mockResolvedValueOnce([{ ...gmail, eventCursor: "20" }]);

	await expect(
		pollNativeProviderEvents(
			context,
			{ ...gmail, eventCursor },
			"token",
			"lease",
			request,
		),
	).resolves.toEqual({ queued: 0, rateLimited: false });

	expect(request.mock.calls.map(([url]) => String(url))).toEqual([
		expect.stringContaining("/history?startHistoryId=10&"),
		expect.stringContaining("/profile?fields=historyId"),
	]);
	expect(mocks.ingest).not.toHaveBeenCalled();
	expect(mocks.update).toHaveBeenCalledExactlyOnceWith(
		context.db,
		gmail.organizationId,
		gmail.id,
		{ eventCursor: "20" },
		"lease",
	);
});

it("keeps the previous Slack boundary until all newer message pages are read", async () => {
	const slack: Subscription = {
		...gmail,
		adapter: "slack_channel",
		resourceKey: "C123",
	};
	const poll = (position: object, body: unknown) =>
		pollNativeProviderEvents(
			context,
			{ ...slack, eventCursor: JSON.stringify(position) },
			"token",
			"lease",
			vi.fn<typeof fetch>().mockResolvedValue(Response.json(body)),
		);
	const baseline = { oldest: "100.000000" };
	await poll(baseline, {
		ok: true,
		has_more: true,
		messages: [
			{ ts: "103.000000" },
			{ ts: "102.000000", subtype: "channel_join" },
		],
	});
	const next = { ...baseline, head: "103.000000", latest: "102.000000" };
	expect(mocks.update.mock.lastCall?.[3]?.eventCursor).toBe(
		JSON.stringify(next),
	);
	await poll(next, { ok: true, messages: [{ ts: "101.000000" }] });
	expect(mocks.update.mock.lastCall?.[3]?.eventCursor).toBe(
		JSON.stringify({ oldest: "103.000000" }),
	);
	expect(mocks.ingest.mock.calls.map((call) => call[2].eventId)).toEqual([
		"103.000000",
		"101.000000",
	]);
});
