import { sessionKeyFromTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import * as z from "zod";
import { ConversationFacet } from "./conversation-facet";
import { releaseOnExit } from "./rpc-lifetime";
import type { RuntimeRequestHost } from "./runtime-request-host";
import { refuseFleetOperatorRequest } from "./fleet-operator-request";
import {
	compareParentOriginals,
	withholdParentCopies,
	withheldReply,
	withoutReplies,
} from "./withheld-billing-figures";
import { dailyLogPath } from "./workspace";

/** Fleet-scoped: a paused or retired agent has no host that resolves. */
export const WITHHOLD_BILLING_PATH = "/__internal/withhold-billing-figures";

const Input = z.strictObject({
	/** Name of the stored object, and the agent it must belong to. */
	agentName: z.string().min(1),
	tediId: z.string().min(1),
	conversationId: z.string().min(1),
	since: z.string().min(1),
	/** First billing read, or null when it only read a routing receipt. */
	figuresSince: z.string().min(1).nullable(),
	countOnly: z.boolean().default(false),
	replies: z
		.array(z.strictObject({ text: z.string(), day: z.iso.date() }))
		.max(100),
});
export type WithholdBillingInput = z.infer<typeof Input>;

/** Leaves the caller, who waits 25 seconds, time for the rest. */
const SCAN_BUDGET_MS = 10_000;

export interface WithheldBillingCounts {
	conversationRecords: number;
	parentRecords: number;
	dailyLogs: number;
	/** 1 when the object now belongs to another agent, so none of it was read. */
	reusedObjects: number;
	kept: Record<string, number>;
}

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
	input: WithholdBillingInput,
): Promise<WithheldBillingCounts | { unfinished: true }> {
	const { conversationId, since, figuresSince, countOnly, tediId } = input;
	const replies = input.replies.map(({ text, day }) => ({
		day,
		text,
		shown: withheldReply(text, figuresSince !== null),
	}));
	const { slug } = host.state;
	// An agent that never saved its identity here has saved no answers either.
	if (host.state.tediId && host.state.tediId !== tediId)
		return {
			conversationRecords: 0,
			parentRecords: 0,
			dailyLogs: 0,
			reusedObjects: 1,
			kept: {},
		};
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
		// Each slice is a call of its own, so a long chat holds nobody up.
		const deadline = Date.now() + SCAN_BUDGET_MS;
		let scan = await facet.checkBillingFigures(countOnly);
		while (!scan.done) {
			if (Date.now() > deadline) return { unfinished: true };
			scan = await facet.checkBillingFigures(countOnly);
		}
		conversationRecords = countOnly
			? scan.matched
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
	return {
		conversationRecords,
		parentRecords,
		dailyLogs,
		reusedObjects: 0,
		kept,
	};
}

/** Calls the named object directly, so it also reaches paused agents. */
export async function handleWithholdBilling(
	request: Request,
	env: Cloudflare.Env,
): Promise<Response> {
	const refused = await refuseFleetOperatorRequest(request, env);
	if (refused) return refused;
	const input = Input.safeParse(await request.json().catch(() => null));
	if (!input.success)
		return Response.json(
			{ ok: false, error: "invalid_input" },
			{ status: 400 },
		);
	const stub = durableObjectStubByName(
		env.TEDI_AGENT,
		env,
		input.data.agentName,
	);
	try {
		return Response.json({
			ok: true,
			...(await stub.withholdBillingFigures(input.data)),
		});
	} catch (error) {
		console.warn(
			JSON.stringify({
				signal: "billing_figures.withhold_failed",
				tediId: input.data.tediId,
				error: error instanceof Error ? error.name : "unknown",
			}),
		);
		return Response.json({ ok: false }, { status: 503 });
	}
}
