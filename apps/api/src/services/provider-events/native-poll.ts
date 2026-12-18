import { z } from "zod";
import { updateProviderEventSubscription } from "@tedix/db/queries/provider-events";
import type { BaseContext } from "../../rpc/orpc";
import { ingestProviderEvent } from "./event-ingest";
import {
	requireProviderResponse,
	slackHistoryFailure,
	SlackHistoryError,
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
const slackHistoryResponse = z.discriminatedUnion("ok", [
	slackHistory,
	slackHistoryFailure,
]);
const slackCursor = z.object({
	oldest: slackTimestamp,
	head: slackTimestamp.optional(),
	latest: slackTimestamp.optional(),
});

function get(request: ProviderFetch, url: URL, token: string) {
	return request(url, {
		headers: { Authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(15_000),
	});
}

async function readJson(response: Response) {
	return (await requireProviderResponse(response)).json();
}

async function readGmailProfileCursor(request: ProviderFetch, token: string) {
	const url = new URL("profile?fields=historyId", GMAIL);
	const profile = z
		.object({ historyId })
		.parse(await readJson(await get(request, url, token)));
	return profile.historyId;
}

function requestGmailHistory(
	request: ProviderFetch,
	token: string,
	cursor: string,
) {
	const url = new URL("history", GMAIL);
	url.search = new URLSearchParams({
		startHistoryId: cursor,
		historyTypes: "messageAdded",
		labelId: "INBOX",
		maxResults: String(PAGE_SIZE),
		fields:
			"historyId,nextPageToken,history(id,messagesAdded(message(id,threadId)))",
	}).toString();
	return get(request, url, token);
}

async function readSlack(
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
	const body = slackHistoryResponse.parse(
		await readJson(await get(request, url, token)),
	);
	if (!body.ok) throw new SlackHistoryError(body.error);
	return body;
}

/** Snapshot the point from which to watch and check access before creating a row. */
export async function initializeNativeProviderPoll(
	row: Subscription,
	token: string,
	request: ProviderFetch = fetch,
) {
	if (row.adapter === "gmail_inbox") {
		const cursor = await readGmailProfileCursor(request, token);
		const response = await requestGmailHistory(request, token, cursor);
		gmailHistory.parse(await readJson(response));
		return cursor;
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
	const response = await requestGmailHistory(
		request,
		token,
		historyId.parse(row.eventCursor),
	);
	if (response.status === 404) {
		return {
			cursor: await readGmailProfileCursor(request, token),
			events: [],
			historyExpired: true,
		};
	}
	const page = gmailHistory.parse(await readJson(response));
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
	const updated = await updateProviderEventSubscription(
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
	if ("historyExpired" in page && page.historyExpired && updated.length) {
		console.warn("gmail_history_expired_older_messages_skipped", {
			organizationId: row.organizationId,
			subscriptionId: row.id,
		});
	}
	return { queued, rateLimited };
}
