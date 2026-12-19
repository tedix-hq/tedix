/**
 * Where a person's chats belong, kept as their own memory. Each accepted or
 * declined proposal from the chat tedi, and each move the person makes by
 * hand, becomes one short private fact of their personal tedi. The tedi reads
 * these through `env.person.memory` before it proposes the next move, so it
 * improves from corrections instead of from rules in code.
 */

import { createRouterClient } from "@orpc/server";
import { listPersonalTediIdsOwnedBy } from "@tedix/db/queries/tedi-reads";
import type { BaseContext } from "../rpc/orpc";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { buildInternalServiceBindingContext } from "../rpc/routers/kernel/internal-service-binding-context";

export type ChatPlacementOutcome = "accepted" | "declined" | "manual";

export const CHAT_PLACEMENT_DOMAIN = "chat-placement";

function oneLine(text: string, limit: number) {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

/** The sentence kept in memory; names and the tedi's reason only. */
export function chatPlacementContent(input: {
	outcome: ChatPlacementOutcome;
	fromName: string;
	toName: string;
	reason?: string;
}): string {
	const from = oneLine(input.fromName, 80);
	const to = oneLine(input.toName, 80);
	const reason = input.reason ? oneLine(input.reason, 300) : "";
	if (input.outcome === "manual")
		return `Workspace placement: I moved a chat from "${from}" to "${to}" myself.`;
	const decision =
		input.outcome === "accepted"
			? `I accepted a proposal to move a chat from "${from}" to "${to}"`
			: `I declined a proposal to move a chat from "${from}" to "${to}"; it belongs elsewhere or stays where it is`;
	return `Workspace placement: ${decision}.${reason ? ` The tedi's reason was: ${reason}` : ""}`;
}

export interface ChatPlacementFact {
	content: string;
	summary: string;
	domain: string;
	factType: "preference";
	tediId: string;
	visibility: "private";
	confidence: number;
	source: string;
	memoryScope: "tedi";
	usePolicy: "can_use_as_evidence";
	reviewStatus: "confirmed";
	metadata: { producer: "chat-placement"; outcome: ChatPlacementOutcome };
}

type Learn = (
	context: BaseContext,
	fact: ChatPlacementFact,
) => Promise<unknown>;

const learnThroughMemoryGraph: Learn = async (context, fact) => {
	const { memoryGraphContractRouter } =
		await import("../rpc/routers/memory-graph");
	return createRouterClient(memoryGraphContractRouter, { context }).learn(fact);
};

/**
 * Stores the lesson for the person and never throws: the move or decline it
 * follows has already happened. Returns whether a fact was written.
 */
export async function recordChatPlacementLesson(
	context: BaseContext,
	input: {
		organizationId: string;
		userId: string;
		outcome: ChatPlacementOutcome;
		fromName: string;
		toName: string;
		reason?: string;
	},
	learn: Learn = learnThroughMemoryGraph,
): Promise<boolean> {
	try {
		const [tediId] = await listPersonalTediIdsOwnedBy(
			context.db,
			input.organizationId,
			input.userId,
			1,
		);
		if (!tediId) return false;
		const content = chatPlacementContent(input);
		await learn(
			buildInternalServiceBindingContext(context, input.organizationId),
			{
				content,
				summary: oneLine(content, 200),
				domain: CHAT_PLACEMENT_DOMAIN,
				factType: "preference",
				tediId,
				visibility: "private",
				// The person decided this themself, so it is not left for review.
				confidence: input.outcome === "manual" ? 0.7 : 0.9,
				source: `os-chat-placement://${input.outcome}`,
				memoryScope: "tedi",
				usePolicy: "can_use_as_evidence",
				reviewStatus: "confirmed",
				metadata: { producer: "chat-placement", outcome: input.outcome },
			},
		);
		return true;
	} catch (error) {
		console.warn("[chat-placement] could not store the lesson", {
			exception: safeExceptionTopology(error),
		});
		return false;
	}
}
