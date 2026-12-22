import { describe, expect, it } from "vite-plus/test";
import { OUTBOUND_SCHEMA } from "@tedix/api-contract/schemas/outbound";
import { deckAsk } from "@tedix/api-contract/utils/deck-ask";
import { decisionNeedsPerson } from "@tedix/api-contract/schemas/os-decision-deck";
import { DECISION_DECK_EXAMPLES } from "../../dev/decision-deck-fixture";
import {
	classReadiness,
	decisionEnvelope,
	envelopeAnswer,
	type DecisionLearningReceipt,
} from "./decision-deck";

describe("decision deck policy projection", () => {
	it("groups a staged outbound draft until it expires or leaves pending review", () => {
		const now = new Date("2026-10-17T10:00:00Z");
		const card = (outboundStatus: string, expiresAt: string) => ({
			kind: "outbound",
			requestedAt: now.toISOString(),
			request: {
				expiresAt,
				metadata: { schema: OUTBOUND_SCHEMA, outboundStatus },
			},
		});
		const future = "2026-10-17T11:00:00Z";
		expect(deckAsk(card("waiting_on_you", future), now)).toMatchObject({
			draftedNotSent: true,
		});
		expect(
			deckAsk(card("waiting_on_you", now.toISOString()), now),
		).toMatchObject({
			draftedNotSent: false,
			expired: true,
		});
		for (const terminal of ["sent", "rejected", "send_unknown"])
			expect(deckAsk(card(terminal, future), now).draftedNotSent).toBe(false);
	});

	it("keeps protected effects and uncertainty in review, while reversible implementation leaves the deck", () => {
		const implementation = {
			...DECISION_DECK_EXAMPLES[5]!,
			protectedEffects: [],
			reversibility: "two_way" as const,
		};
		expect(decisionNeedsPerson(implementation)).toBe(false);
		for (const kind of ["outbound", "approval"] as const)
			expect(decisionNeedsPerson({ ...implementation, kind })).toBe(true);
		expect(
			decisionNeedsPerson({ ...implementation, protectedEffects: ["data"] }),
		).toBe(true);
		expect(
			decisionNeedsPerson({ ...implementation, reversibility: "unknown" }),
		).toBe(true);
		expect(
			decisionNeedsPerson({ ...implementation, tasteOrStrategy: true }),
		).toBe(true);
	});
	it("uses distinct evidence, resets on a rejection and never treats delegation or edits as unchanged approval", () => {
		const receipt = (
			id: string,
			signal = "approve-as-is",
			choice = "approve",
		): DecisionLearningReceipt => ({
			id,
			classId: "architecture",
			signal,
			choice,
			at: `2026-10-17T10:0${id}:00Z`,
		});
		const receipts = [
			{ ...receipt("0"), classId: "marketing" },
			receipt("1"),
			receipt("2"),
			receipt("2"),
		];
		expect(classReadiness(receipts, "architecture", 2)).toMatchObject({
			unchanged: 2,
			ready: true,
		});
		for (const row of [
			receipt("3", "rejected", "reject"),
			receipt("3", "edited", "change"),
			receipt("3", "answer", "delegate"),
		])
			expect(
				classReadiness([...receipts, row], "architecture", 2),
			).toMatchObject({ unchanged: 0, ready: false });
	});
	it("saves the chosen option's own words, in the kind of response the request takes", () => {
		const retry = {
			id: "retry",
			label: "Try again",
			intent: "approve" as const,
			consequence: "The agent starts this task again.",
			cost: "Agent time.",
		};
		const decision = {
			classId: "lane-hold.execution_hold",
			options: [
				{
					id: "later",
					label: "Later",
					intent: "later" as const,
					consequence: "Keeps this card.",
					cost: "The task waits.",
				},
				retry,
			],
		};
		const feedback = (action: string) => ({
			action,
			body: "",
			signal: "approve-as-is" as const,
		});
		const answer = envelopeAnswer(
			{ id: "request", version: 3, kind: "input" },
			decision,
			feedback("retry"),
			"approve",
			40,
		);
		expect(answer.body).toContain(retry.label);
		expect(answer.body).toContain(retry.consequence);
		expect(answer).toMatchObject({
			requestId: "request",
			expectedRequestVersion: 3,
			responseKind: "input_provided",
			resolvesRequest: true,
			metadata: { cardAction: "retry", decisionChoice: "approve" },
		});
		expect(
			envelopeAnswer(
				{ id: "request", version: 3, kind: "question" },
				decision,
				feedback("later"),
				"later",
				40,
			),
		).toMatchObject({ responseKind: "answer", resolvesRequest: false });
	});
});

it("preserves a draft preview during curation and accepts a later human edit", () => {
	const metadata = {
		decisionDeck: {
			...DECISION_DECK_EXAMPLES[0],
			preview: { body: "Original draft" },
		},
		cardContent: "Short curator recommendation",
		cardRevision: 2,
		curation: {
			schema: "tedix.deck-curation.v1",
			revision: 2,
			status: "open",
			successorId: null,
			penalty: 0,
			reason: "Summary",
			evidenceRefs: [],
			model: null,
			exampleIds: [],
		},
	};
	expect(decisionEnvelope(metadata)?.preview?.body).toBe("Original draft");
	expect(
		decisionEnvelope({
			...metadata,
			cardRevision: 3,
			cardContent: "Human edited draft",
		})?.preview?.body,
	).toBe("Human edited draft");
	expect(
		decisionEnvelope({
			...metadata,
			cardRevision: 4,
			curation: {
				...metadata.curation,
				revision: 4,
				draftBody: "  Human edited draft\n",
			},
		})?.preview?.body,
	).toBe("  Human edited draft\n");
});
