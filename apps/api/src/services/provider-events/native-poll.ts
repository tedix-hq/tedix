import { z } from "zod";
import { updateProviderEventSubscription } from "@tedix/db/queries/provider-events";
import type { BaseContext } from "../../rpc/orpc";
import { ingestProviderEvent } from "./mcp-events";
import {
	requireProviderResponse,
	type ProviderFetch,
	type Subscription,
} from "./types";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me/";
const SLACK = "https://slack.com/api/conversations.history";
const PAGE_SIZE = 15;
const historyId = z.string().regex(/^\d+$/);
const gmailHistory = z.object({
	historyId,
	nextPageToken: z.string().optional(),
	history: z
		.array(
			z.object({
				id: historyId,
				messagesAdded: z
					.array(
						z.object({
							message: z.object({
								id: z.string().min(1),
								threadId: z.string(),
							}),
						}),
					)
					.default([]),
			}),
		)
		.default([]),
});
const slackTimestamp = z.string().regex(/^\d+\.\d{6}$/);
const slackHistory = z.object({
	ok: z.literal(true),
	messages: z.array(
		z.object({
			ts: slackTimestamp,
			subtype: z.string().optional(),
		}),
	),
	has_more: z.boolean().optional(),
	response_metadata: z
		.object({ next_cursor: z.string().optional() })
		.optional(),
});
const slackCursor = z.object({
	oldest: slackTimestamp,
	head: slackTimestamp.optional(),
	latest: slackTimestamp.optional(),
});

async function get(request: ProviderFetch, url: URL, token: string) {
	return (
		await requireProviderResponse(
			await request(url, {
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(15_000),
			}),
		)
	).json();
}

function readGmail(request: ProviderFetch, token: string, cursor: string) {
	const url = new URL("history", GMAIL);
	url.search = new URLSearchParams({
		startHistoryId: cursor,
		historyTypes: "messageAdded",
		labelId: "INBOX",
		maxResults: String(PAGE_SIZE),
		fields:
			"historyId,nextPageToken,history(id,messagesAdded(message(id,threadId)))",
	}).toString();
	return get(request, url, token).then((body) => gmailHistory.parse(body));
}

function readSlack(
	request: ProviderFetch,
	row: Subscription,
	token: string,
	cursor: z.infer<typeof slackCursor>,
) {
	const url = new URL(SLACK);
	url.search = new URLSearchParams({
		channel: row.resourceKey,
		oldest: cursor.oldest,
		...(cursor.latest ? { latest: cursor.latest } : {}),
		limit: String(PAGE_SIZE),
	}).toString();
	return get(request, url, token).then((body) => slackHistory.parse(body));
}

/** Snapshot the point from which to watch and check access before creating a row. */
export async function initializeNativeProviderPoll(
	row: Subscription,
	token: string,
	request: ProviderFetch = fetch,
) {
	if (row.adapter === "gmail_inbox") {
		const url = new URL("profile?fields=historyId", GMAIL);
		const profile = z
			.object({ historyId })
			.parse(await get(request, url, token));
		await readGmail(request, token, profile.historyId);
		return profile.historyId;
	}
	const cursor = { oldest: (Date.now() / 1000).toFixed(6) };
	await readSlack(request, row, token, cursor);
	return JSON.stringify(cursor);
}

async function readGmailPage(
	row: Subscription,
	token: string,
	request: ProviderFetch,
) {
	const page = await readGmail(
		request,
		token,
		historyId.parse(row.eventCursor),
	);
	const cursor = page.nextPageToken ? page.history.at(-1)?.id : page.historyId;
	if (!cursor) throw new Error("Gmail history did not advance");
	return {
		cursor,
		events: page.history.flatMap(({ messagesAdded }) =>
			messagesAdded.map(({ message }) => ({
				eventId: message.id,
				data: { type: "new_email", ...message },
			})),
		),
	};
}

async function readSlackPage(
	row: Subscription,
	token: string,
	request: ProviderFetch,
) {
	const position = slackCursor.parse(JSON.parse(row.eventCursor ?? ""));
	const page = await readSlack(request, row, token, position);
	const head = position.head ?? page.messages[0]?.ts;
	const last = page.messages.at(-1)?.ts;
	const more = page.has_more || !!page.response_metadata?.next_cursor;
	if (more && (!head || !last || last === position.latest))
		throw new Error("Slack channel history did not advance");
	const next = more
		? { oldest: position.oldest, head, latest: last }
		: { oldest: head ?? position.oldest };
	return {
		cursor: JSON.stringify(next),
		events: page.messages
			.filter(
				({ subtype }) =>
					!subtype || subtype === "file_share" || subtype === "bot_message",
			)
			.map(({ ts }) => ({
				eventId: ts,
				data: { type: "new_channel_message", channel: row.resourceKey, ts },
			})),
	};
}

export async function pollNativeProviderEvents(
	context: BaseContext,
	row: Subscription,
	token: string,
	leaseUntil: string,
	request: ProviderFetch = fetch,
) {
	const page =
		row.adapter === "gmail_inbox"
			? await readGmailPage(row, token, request)
			: await readSlackPage(row, token, request);
	let queued = 0;
	let rateLimited = false;
	for (const event of page.events) {
		const outcome = await ingestProviderEvent(
			context,
			row,
			event,
			undefined,
			leaseUntil,
		);
		if (outcome === "queued") queued++;
		if (outcome === "rate_limited") rateLimited = true;
	}
	await updateProviderEventSubscription(
		context.db,
		row.organizationId,
		row.id,
		{
			eventCursor: page.cursor,
			...(page.events.length
				? { lastNotificationAt: new Date().toISOString() }
				: {}),
		},
		leaseUntil,
	);
	return { queued, rateLimited };
}
