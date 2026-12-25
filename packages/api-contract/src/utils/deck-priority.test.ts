import { expect, it } from "vite-plus/test";
import { isVagueAsk } from "./decision-card-copy-validation";
import { compareDeckPriority, deckPriority } from "./deck-priority";
import {
	missingDetailsReason,
	PROPOSAL_DIGEST_SCHEMA,
	proposalDigestPrompt,
	proposalsMissingDetails,
} from "./proposal-digest";

const now = new Date("2026-12-25T19:39:00Z");
const daysAgo = (days: number) =>
	new Date(now.getTime() - days * 86_400_000).toISOString();

it("puts urgent and recent asks before old ones, whatever the old ones once needed", () => {
	const asks = {
		oldMissedDeadline: {
			requestedAt: daysAgo(16),
			deadline: daysAgo(9),
			critical: true,
			blocks: 3,
		},
		month: { requestedAt: daysAgo(30), costs: true },
		yesterday: { requestedAt: daysAgo(1) },
		lastWeek: { requestedAt: daysAgo(8) },
		neededNow: { requestedAt: daysAgo(0), neededNow: true },
		oldButRunningWorkWaits: { requestedAt: daysAgo(30), blocksRunning: true },
		detailsOnly: {
			requestedAt: daysAgo(0),
			neededNow: true,
			detailsOnly: true,
		},
	};
	const order = Object.entries(asks)
		.map(([name, ask]) => ({ name, ...deckPriority(ask, now) }))
		.sort(compareDeckPriority)
		.map(({ name }) => name);
	expect(order).toEqual([
		"neededNow",
		"oldButRunningWorkWaits",
		"yesterday",
		"lastWeek",
		"oldMissedDeadline",
		"month",
		"detailsOnly",
	]);
});

it("recognizes a digest that only asks for missing details from its stored text", () => {
	const id = "11111111-1111-4111-8111-111111111111";
	const digest = (...reasons: string[]) => ({
		metadata: { schema: PROPOSAL_DIGEST_SCHEMA },
		prompt: proposalDigestPrompt(
			reasons.map((reason) => ({ id, title: "Add [a] form", reason })),
		),
	});
	const missing = `${missingDetailsReason(["an owner", "a goal"])} Fill in the missing details and review the proposal.`;
	expect(proposalsMissingDetails(digest(missing))).toEqual([
		{ id, title: "Add a form", missing: "an owner, a goal" },
	]);
	expect(
		proposalsMissingDetails(digest(missing, "Declared risk is high. Decide.")),
	).toBeNull();
	expect(
		proposalsMissingDetails({ ...digest(missing), metadata: {} }),
	).toBeNull();
});

it.each([
	["Ask the choice?", true],
	["Which option?", true],
	["Enable it?", true],
	["Renew Atlas?", false],
	["Approve migration?", false],
	["发布页面?", false],
])("knows whether %s names its subject", (title, vague) => {
	expect(isVagueAsk(title)).toBe(vague);
});
