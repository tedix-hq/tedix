import { sessionKeyFromTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import * as z from "zod";
import { ConversationFacet } from "./conversation-facet";
import { releaseOnExit } from "./rpc-lifetime";
import type { RuntimeRequestHost } from "./runtime-request-host";
import {
	compareParentOriginals,
	withholdParentCopies,
	withheldReply,
	withoutReplies,
} from "./withheld-billing-figures";
import { dailyLogPath } from "./workspace";

export const WITHHOLD_BILLING_PATH = "/__admin/withhold-billing-figures";

const Input = z.strictObject({
	conversationId: z.string().min(1),
	since: z.string().min(1),
	/** First billing read, or null when it only read a routing receipt. */
	figuresSince: z.string().min(1).nullable(),
	countOnly: z.boolean().default(false),
	replies: z
		.array(z.strictObject({ text: z.string(), day: z.iso.date() }))
		.max(100),
});

/**
 * Operator call from the API's one-time clean-up: takes the figures of one
 * conversation out of this tedi's own copies. Returns counts only. Its git
 * history keeps the original daily log.
 */
export async function withholdBillingFigures(
	host: Pick<
		RuntimeRequestHost,
		"ctx" | "env" | "state" | "subAgent" | "hasSubAgent"
	>,
	request: Request,
): Promise<Response> {
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });
	const input = Input.safeParse(await request.json().catch(() => null));
	if (!input.success)
		return Response.json(
			{ ok: false, error: "invalid_input" },
			{ status: 400 },
		);
	const { conversationId, since, figuresSince, countOnly } = input.data;
	const replies = input.data.replies.map(({ text, day }) => ({
		day,
		text,
		shown: withheldReply(text, figuresSince !== null),
	}));
	const { tediId, slug } = host.state;
	if (!tediId) return new Response("no tediId", { status: 412 });
	const sessionKey = sessionKeyFromTediConversationId({
		conversationId,
		tediRef: slug,
	});

	const name = sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_");
	let conversationRecords = 0;
	let kept = countOnly
		? compareParentOriginals(host.ctx.storage, sessionKey)
		: {};
	if (host.hasSubAgent("ConversationFacet", name)) {
		const facet = await host.subAgent(ConversationFacet, name);
		using _facet = releaseOnExit(facet);
		const matched = await facet.checkBillingFigures(countOnly);
		conversationRecords = countOnly
			? matched
			: await facet.withheldRecordCount();
		if (countOnly) kept = { ...kept, ...(await facet.keptBillingOriginals()) };
	}
	const parentRecords = withholdParentCopies(host.ctx.storage, {
		sessionKey,
		sinceMs: Date.parse(since),
		figuresSinceMs: figuresSince === null ? null : Date.parse(figuresSince),
		replies,
		countOnly,
	});

	let dailyLogs = 0;
	if (host.env.ARTIFACTS && replies.length) {
		const [{ commitDailyLogs }, { readFileFromExistingRepo }] =
			await Promise.all([
				import("./artifacts-git"),
				import("./artifacts-git-read"),
			]);
		const files = [];
		for (const day of new Set(replies.map((reply) => reply.day))) {
			const path = dailyLogPath(day);
			const saved = await readFileFromExistingRepo(
				host.env.ARTIFACTS,
				host.env.CF_ACCOUNT_ID,
				"tedix-prod",
				tediId,
				path,
			);
			if (saved === null) continue;
			const content = withoutReplies(saved, replies);
			if (content !== saved) files.push({ path, content });
		}
		if (files.length && !countOnly)
			// A flush in between makes this push fail; the caller sends it again.
			await commitDailyLogs({
				artifacts: host.env.ARTIFACTS,
				assertReady: async () => {},
				accountId: host.env.CF_ACCOUNT_ID,
				namespace: "tedix-prod",
				tediId,
				slug: slug || tediId,
				files,
				message: "withhold billing figures from daily logs",
			});
		dailyLogs = files.length;
	}
	return Response.json({
		ok: true,
		conversationRecords,
		parentRecords,
		dailyLogs,
		kept,
	});
}
