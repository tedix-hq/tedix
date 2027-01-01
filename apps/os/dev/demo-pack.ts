/**
 * Sample-data pack for the fixture OS: a fictional price-comparison company
 * ("PricePilot") with three focus use cases: Reddit opportunities reviewed by
 * Maya, invoice and stock reconciliation, and critical error reports.
 *
 * Every name, thread, amount and address is invented. The JSON under
 * `demo-pack/` is the only source; nothing reads a tenant or sends anything.
 * Dates are shifted onto "now" each time the pack is built, so the data always
 * reads as today, and a pack older than a week is rebuilt on the next read.
 */

import { readFileSync } from "node:fs";
import {
	RecommendationAnswerSchema,
	RecommendationReviewSchema,
} from "@tedix/api-contract/schemas/os-recommendation-review";
import { CoverageHandoffSchema } from "@tedix/api-contract/schemas/coverage-handoff";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { sheetContent } from "./local-output-content";
import workOutcomesManifest from "../src/runtime-apps/work-outcomes/manifest.json";
import holidayHandoffManifest from "../src/runtime-apps/holiday-handoff/manifest.json";
import contractRemindersManifest from "../src/runtime-apps/contract-reminders/manifest.json";
import { RpcError } from "./local-fixtures/core";
import { SAMPLE_MEMBER } from "./local-fixtures/apps";
import { workItem, WORK_ITEMS } from "./local-fixtures/work";
import cardsData from "./demo-pack/cards.json";
import chatsData from "./demo-pack/chats.json";
import documentsData from "./demo-pack/documents.json";
import feedData from "./demo-pack/feed.json";
import focusFeed from "../../../packages/api-contract/src/assets/focus-feed.v1.json";
import memberData from "./demo-pack/members.json";
import memoryData from "./demo-pack/memory-facts.json";
import packMeta from "./demo-pack/pack.json";
import presentationData from "./demo-pack/presentations.json";
import skillData from "./demo-pack/skills.json";
import tediData from "./demo-pack/tedis.json";
import workspaceData from "./demo-pack/workspaces.json";
import opportunityCardsApp from "./demo-pack/opportunity-cards-app.json";
import opportunityCardsManifest from "./demo-pack/opportunity-cards-manifest.json";
import type { DeckCurationState } from "@tedix/api-contract/schemas/deck-curation";
import type {
	HandoverItem,
	RemovalCheck,
	RemovalCheckInput,
	RemovalSchedule,
	RemovalScheduleChange,
} from "@tedix/api-contract/schemas/member-removal";

type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;
const DEMO_PACK_MAX_AGE_MS = 7 * DAY_MS;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** Move every ISO instant in `value` by the distance between `anchor` and `nowMs`. */
function shiftDemoDates<T>(value: T, anchorIso: string, nowMs: number): T {
	const delta = nowMs - Date.parse(anchorIso);
	const walk = (node: unknown): unknown => {
		if (typeof node === "string")
			return ISO_INSTANT.test(node)
				? new Date(Date.parse(node) + delta).toISOString()
				: node;
		if (Array.isArray(node)) return node.map(walk);
		if (node && typeof node === "object")
			return Object.fromEntries(
				Object.entries(node).map(([key, child]) => [key, walk(child)]),
			);
		return node;
	};
	return walk(value) as T;
}

export const demoPackIsStale = (builtAtMs: number, nowMs: number): boolean =>
	nowMs - builtAtMs > DEMO_PACK_MAX_AGE_MS;

export type PackCard = (typeof cardsData)[number];
// The root local-D1 seeder consumes these raw pack records directly.
export const demoPackPresentations = presentationData as Record<
	string,
	unknown
>;
export const demoPackWorkspaces = workspaceData;
export const demoPackFeed = (nowMs: number) =>
	shiftDemoDates(feedData, packMeta.anchor, nowMs);

export const demoFeedPolicy = {
	...focusFeed,
	dailyBudget: 9,
	needsYouLimit: 3,
};
export const demoTodayId = "000000b0-0000-4000-8000-000000000001";
export const demoTodayConfig = (tediId: string, personId: string) => ({
	outputId: demoTodayId,
	skillId: "000000b1-0000-4000-8000-000000000001",
	tediId,
	personId,
	timeZone: "Europe/Berlin",
});
export function demoTodayContent(nowMs: number) {
	return canonicalizeOutputContent({
		kind: "document" as const,
		blocks: [
			{ type: "paragraph" as const, text: packMeta.description },
			{
				type: "paragraph" as const,
				text: `Sample digest · updated at ${new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" }).format(nowMs)}`,
			},
			{
				type: "paragraph" as const,
				text: "Nothing is sent. All activity is fictional.",
			},
			{
				type: "table" as const,
				headers: [
					"Project",
					"Goal",
					"Progress",
					"Running",
					"Needs you",
					"Project link",
					"Receipts link",
					"Deck link",
				],
				rows: workspaceData.map((space, i) => [
					space.name,
					space.description,
					demoPackFeed(nowMs)[i]!.body,
					"Nothing running now.",
					`${cardsData.filter((c) => groupOf(c) === i && c.status !== "decided").length} reviews`,
					`/work/projects/${uid(118, i + 1)}`,
					`/work?tab=in-progress&projectId=${uid(118, i + 1)}`,
					`/work?tab=needs-you&type=decisions&projectId=${uid(118, i + 1)}`,
				]),
			},
		],
	});
}

/** The pack's cards as dated rows: day 0 is today, older days are history. */
export function demoPackCards(nowMs: number) {
	return cardsData.map((card: PackCard, index) => ({
		card,
		requestedAt: new Date(
			nowMs - card.day * DAY_MS - (20 + (index % 36) * 4) * 60_000,
		).toISOString(),
	}));
}

export const uid = (family: number, n: number): string =>
	`${family.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

export const demoWorkOutcomesId = uid(49, 42);
export const demoHolidayHandoffId = uid(49, 43);
export const demoContractRemindersId = uid(49, 44);
export const demoContractRegisterId = uid(64, 44);
export const demoNoticeContractId = uid(64, 45);
export const demoRevenueSheetId = uid(64, 21);
export const demoRevenueRevisionId = uid(65, 21);

export type Group = 0 | 1 | 2;
export const groupOf = (card: PackCard): Group =>
	card.category === "Reddit" ? 0 : card.category === "Reconciliation" ? 1 : 2;

function classOf(card: PackCard, group: Group): string {
	if (group === 0)
		return card.label === "noise" ? "reddit.noise" : "reddit.opportunity";
	return group === 1 ? "finance.reconciliation" : "incident.critical-report";
}

export function demoDecisionEnvelope(
	card: PackCard,
	group: Group,
	lesson: { id: string; text: string },
) {
	const reddit = group === 0;
	return {
		version: 1,
		kind: "decision",
		classId: classOf(card, group),
		proposal: card.title,
		whyNow: card.deadline || "Ready for review",
		recommendation: reddit
			? card.label === "noise"
				? "Skip it: there is no buying intent to answer."
				: "Review the reply draft and mark it useful or not useful."
			: "Review the diagnosis and recommendation, then mark it reviewed.",
		preview: { body: card.story },
		reversibility: card.protected ? "one_way" : "two_way",
		informational: card.informational,
		tasteOrStrategy: !card.informational,
		protectedEffects: card.protected ? ["production"] : [],
		blastRadius:
			"Sample data only. No message is sent, no money moves and no system changes.",
		confidence: card.label === "noise" ? 0.52 : 0.88,
		costOfWaiting: "The suggestion stays in the review queue.",
		reasoning: `${card.evidence}\n\n${
			reddit
				? "Reddit Scout found buying intent or a verifiable claim. Reply Writer prepared a factual response."
				: "The agent compared the evidence and summarised the discrepancy."
		}\n\nAll text, amounts and sources are fictional.`,
		lessons: [lesson],
		options: [
			{
				id: "approve",
				label: reddit ? "Useful" : "Reviewed",
				intent: "approve",
				consequence: "Save the review in the demo. Nothing is sent or posted.",
				cost: "No external costs.",
			},
			{
				id: "reject",
				label: "Not useful",
				intent: "reject",
				consequence:
					"Dismiss the suggestion and keep the feedback for the next round.",
				cost: "The opportunity is not pursued.",
			},
			{
				id: "later",
				label: "Later",
				intent: "later",
				consequence: "Leave it open for a later review.",
				cost: "The review waits.",
			},
		],
	};
}

/** The fixture module's mutable pieces; typed loosely because the pack replaces them wholesale. */
export interface DemoFixtureContext {
	state: Row;
	handlers: Record<
		string,
		(
			input: never,
			origin: string,
			userId?: string,
			samplePerson?: string,
		) => unknown
	>;
	tedis: Row[];
	skills: Row[];
	knowledge: Row[];
	projects: Row[];
	orgMembership: Row & { member: Row };
	rationales: Row[];
	memoryHealth: Row;
}

type Rows = Row[];
const list = (state: Row, key: string): Rows => state[key] as Rows;

/** Replace the fixture company with the sample company and serve its Work. */
export function applyDemoPack(
	ctx: DemoFixtureContext,
	nowMs: number = Date.now(),
): { builtAt: number } {
	const { state, handlers: h } = ctx;
	const stamp = () => new Date().toISOString();
	const at = (days: number, minutes = 0) =>
		new Date(nowMs - days * DAY_MS - minutes * 60_000).toISOString();
	const organization = state.organization as Row;
	const orgId = String(organization.id);
	const builtAt = nowMs;

	organization.name = `${packMeta.organization} · Sample data`;
	organization.slug = packMeta.slug;
	organization.description = packMeta.description;
	organization.metadata = {
		website: `https://${packMeta.slug}.example`,
		contactEmail: memberData[0]!.email,
	};
	Object.assign(ctx.orgMembership, {
		organizationName: organization.name,
		organizationSlug: packMeta.slug,
		tediCount: tediData.length,
		mcpGatewaySlug: packMeta.slug,
		mcpGatewayUrl: "http://localhost:3010",
	});
	const owner = ctx.orgMembership.member;
	Object.assign(owner, {
		name: memberData[0]!.name,
		email: memberData[0]!.email,
		lastActiveAt: stamp(),
	});
	const members = [
		owner,
		{
			...owner,
			id: uid(144, 2),
			descopeUserId: "demo-alex",
			userId: "demo-alex",
			role: "admin",
			name: memberData[1]!.name,
			email: memberData[1]!.email,
		},
		{ ...SAMPLE_MEMBER, lastActiveAt: stamp() },
	];
	const departureTasks = [
		"Review the supplier report",
		"Update the handover notes",
	].map((title, index) => ({
		...workItem(0xd1 + index, title, "accepted", null, "normal", at(1)),
		projectId: null,
		accountableOwnerType: "user" as const,
		accountableOwnerId: "demo-alex",
		executorType: "human" as const,
		executorId: "demo-alex",
		stewardType: index === 0 ? ("user" as const) : null,
		stewardId: index === 0 ? "demo-alex" : null,
	}));
	WORK_ITEMS.push(...departureTasks);

	// Tedis: the first fixture row is the template for every sample tedi.
	const tediTemplate = ctx.tedis[0]!;
	ctx.tedis.splice(
		0,
		ctx.tedis.length,
		...tediData.map((tedi, i) => ({
			...tediTemplate,
			id: uid(16, i + 1),
			name: tedi.name,
			displayName: tedi.name,
			slug: tedi.name.toLowerCase().replaceAll(" ", "-"),
			personality: tedi.personality,
			// The template's picture is Nova's own "N"; without one, each tedi shows its glyph.
			avatar: null,
			timezone: "Europe/Berlin",
			language: "en",
			lastActivityAt: stamp(),
			lastSeenAt: stamp(),
		})),
	);
	const leadTedi = (group: Group) => ctx.tedis[group === 0 ? 0 : group + 1]!;

	// Workspaces and projects, one per use case.
	const workspaceTemplate = list(state, "workspaces")[0]!;
	state.workspaces = workspaceData.map((space, i) => ({
		...workspaceTemplate,
		id: uid(48, i + 1),
		name: space.name,
		description: space.description,
		// A workspace made from a blueprint that has a newer version since.
		...("blueprint" in space && space.blueprint
			? {
					sourceBlueprintId: space.blueprint.id,
					sourceBlueprintRevisionId: space.blueprint.revisionId,
					sourceBlueprintRevisionNumber: space.blueprint.revision,
				}
			: {}),
		createdAt: at(2),
		updatedAt: stamp(),
	}));
	const workspaces = list(state, "workspaces");
	const projectTemplate = ctx.projects[0]!;
	ctx.projects.splice(
		0,
		ctx.projects.length,
		...workspaceData.map((space, i) => ({
			...projectTemplate,
			id: uid(118, i + 1),
			name: space.name,
			description: space.description,
			// The template's title and date would make every demo project look alike.
			metadata: { portfolioBucket: "Projects" },
			targetDate: i === 0 ? projectTemplate.targetDate : null,
			leadTediId: leadTedi(i as Group).id,
			workspaceId: workspaces[i]!.id,
		})),
	);
	// Each sample project's Work view is linked into its use-case workspace.
	state.workspaceProjects = workspaces.map((workspace, i) => ({
		id: uid(67, i + 1),
		organizationId: orgId,
		workspaceId: workspace.id,
		projectId: ctx.projects[i]!.id,
		status: "active",
		createdByKind: "user",
		createdById: "dev-operator",
		createdAt: at(2),
		updatedAt: at(2),
		removedAt: null,
	}));

	const skillTemplate = ctx.skills[0]!;
	ctx.skills.splice(
		0,
		ctx.skills.length,
		...skillData.map((title, i) => ({
			...skillTemplate,
			id: uid(32, i + 1),
			tediId: ctx.tedis[i]!.id,
			title,
			slug: title.toLowerCase().replace(/[^a-z]+/g, "-"),
			description: ctx.tedis[i]!.personality,
			summary: ctx.tedis[i]!.personality,
			content: `# ${title}\n\n${String(ctx.tedis[i]!.personality)}\n\n1. Read the sample inputs.\n2. Prepare evidence and a recommendation.\n3. Ask the person to review.\n4. Keep the feedback.`,
			lastUsedAt: stamp(),
			tags: ["sample-data"],
			successCount: [9, 48, 8, 8][i] ?? 1,
		})),
	);

	// Memory facts: what the company has taught its tedis.
	const knowledgeTemplate = ctx.knowledge[0]!;
	ctx.knowledge.splice(
		0,
		ctx.knowledge.length,
		...memoryData.map(([title, content], i) => ({
			...knowledgeTemplate,
			id: uid(115, i + 1),
			title,
			content,
			tediId: ctx.tedis[i < 5 ? 0 : i === 5 ? 2 : 3]!.id,
			entryType: "convention",
			tags: ["sample-data", "learned-rule"],
			createdAt: at(2, i * 12),
			updatedAt: at(0, i * 5),
			confidence: 0.94,
		})),
	);
	const rationaleTemplate = ctx.rationales[0]!;
	ctx.rationales.splice(
		0,
		ctx.rationales.length,
		...ctx.knowledge.slice(0, 6).map((fact, i) => ({
			...rationaleTemplate,
			id: uid(114, i + 1),
			tediId: fact.tediId,
			action: fact.title,
			rationale: fact.content,
			runId: null,
			proofRef: null,
			outcome: "Feedback saved in the sample data.",
			outcomeStatus: "success",
			createdAt: at(1, 120 + i * 5),
			completedAt: at(1, 120 + i * 5),
		})),
	);
	Object.assign(ctx.memoryHealth, {
		totalFacts: memoryData.length,
		activeFacts: memoryData.length,
		archivedFacts: 0,
		totalGaps: 0,
		totalOpinions: 0,
		totalEdges: 0,
		totalDomains: 3,
		avgConfidence: 0.94,
		orphanRatio: 0,
		staleFacts: 0,
		contradictions: 0,
		curiosityQueue: { queued: 0, exploring: 0, completedTotal: 0 },
	});

	// Documents (one per workspace) and chats.
	const outputTemplate = list(state, "outputs")[0]!;
	const revisionTemplate = list(state, "outputRevisions").find(
		(row) => row.outputId === outputTemplate.id,
	)!;
	state.outputs = documentsData.map(([title], i) => ({
		...outputTemplate,
		id: uid(64, i + 1),
		workspaceId: workspaces[i]!.id,
		title,
		currentRevisionId: uid(65, i + 1),
		createdById: leadTedi(i as Group).id,
		createdAt: at(1),
		updatedAt: stamp(),
	}));
	state.outputRevisions = documentsData.map(([title, text], i) => ({
		...revisionTemplate,
		id: uid(65, i + 1),
		outputId: uid(64, i + 1),
		content: canonicalizeOutputContent({
			kind: "document",
			blocks: [
				{ type: "heading", level: 1, text: String(title) },
				{ type: "paragraph", text: String(text) },
				{
					type: "paragraph",
					text: "This is sample data. Every name, amount and source is fictional.",
				},
			],
		}),
		createdAt: stamp(),
	}));
	list(state, "outputs").push({
		...outputTemplate,
		id: demoRevenueSheetId,
		workspaceId: workspaces[0]!.id,
		kind: "sheet",
		title: "Weekly Revenue Summary",
		currentRevisionId: demoRevenueRevisionId,
		updatedAt: stamp(),
	});
	list(state, "outputRevisions").push({
		...revisionTemplate,
		id: demoRevenueRevisionId,
		outputId: demoRevenueSheetId,
		content: sheetContent,
		createdAt: stamp(),
	});
	state.workspaceResources = [];
	state.collaborationProposals = [];
	state.executions = [];
	const conversationTemplate = list(state, "conversations")[0]!;
	const messageTemplate = list(state, "messages")[0]!;
	state.conversations = chatsData.map(([title], i) => ({
		...conversationTemplate,
		id: uid(96, i + 1),
		title,
		messageCount: 2,
		lastMessageAt: at(0, 120 + i * 5),
		createdAt: at(2),
		updatedAt: stamp(),
	}));
	state.messages = chatsData.flatMap(([, question, answer], i) =>
		[question, answer].map((content, j) => ({
			...messageTemplate,
			id: uid(97, i * 2 + j + 1),
			conversationId: uid(96, i + 1),
			role: j ? "assistant" : "user",
			content,
			// The question is one minute older than the conversation's last message.
			createdAt: at(0, 120 + i * 5 + (j === 0 ? 1 : 0)),
		})),
	);
	state.homeRuns = [];

	const todayRevisionId = uid(177, 1);
	list(state, "outputs").push({
		...outputTemplate,
		id: demoTodayId,
		workspaceId: workspaces[0]!.id,
		title: "PricePilot Today",
		currentRevisionId: todayRevisionId,
	});
	list(state, "outputRevisions").push({
		...revisionTemplate,
		id: todayRevisionId,
		outputId: demoTodayId,
		content: demoTodayContent(nowMs),
		createdAt: at(0),
	});
	h["organizationPurpose/getActive"] = () => ({ charter: null });

	// Deck cards as work-interaction requests.
	const requests = demoPackCards(nowMs).map(({ card, requestedAt }, index) => {
		const group = groupOf(card);
		const actor = leadTedi(group);
		const lesson = ctx.knowledge[group === 0 ? 1 : group === 1 ? 5 : 6]!;
		const decision = demoDecisionEnvelope(card, group, {
			id: String(lesson.id),
			text: String(lesson.content),
		});
		const resolved = card.status === "decided";
		const request: Row = {
			id: card.id,
			orgId,
			workItemId: null,
			caseId: null,
			projectId: ctx.projects[group]!.id,
			kind: "question",
			subject: card.title,
			prompt: `${card.evidence}\n\n${card.story}`,
			requestedFromType: "user",
			requestedFromId: "dev-operator",
			creatorType: "tedi",
			creatorId: actor.id,
			creatorSessionId: null,
			state: resolved ? "resolved" : "open",
			requestedAt,
			dueAt: null,
			expiresAt: null,
			resolvedAt: resolved
				? new Date(Date.parse(requestedAt) + 40 * 60_000).toISOString()
				: null,
			version: 1,
			metadata: {
				decisionDeck: decision,
				cardContent: card.story,
				sampleData: true,
				sourceLabel: card.evidence,
				cardPresentation:
					(presentationData as Record<string, unknown>)[card.id] ?? null,
			},
		};
		return {
			request,
			effectiveState: request.state as string,
			canRespond: !resolved,
			canCancel: false,
			workItem: null,
			responseCount: resolved ? 1 : 0,
			askedBy: String(actor.displayName),
			rank: cardsData.length - index,
			card,
		};
	});
	type Request = (typeof requests)[number];
	const createdRequests = new Map<string, Request>();
	const find = (id: string): Request => {
		const row =
			createdRequests.get(id) ??
			requests.find((item) => item.request.id === id);
		if (!row) throw new RpcError("NOT_FOUND", "Sample request not found");
		return row;
	};
	const responses = new Map<string, Row>();
	const response = (row: Request, input: Row = {}): Row => ({
		id: uid(168, requests.indexOf(row) + 1),
		requestId: row.request.id,
		responseKind: "answer",
		body: row.card.decision ?? "Useful",
		resolvesRequest: true,
		artifactRef: null,
		artifactVersion: null,
		artifactDigest: null,
		respondedByType: "user",
		respondedById: "dev-operator",
		respondedBySessionId: null,
		respondedAt: row.request.resolvedAt ?? stamp(),
		metadata: { sampleData: true },
		...input,
	});
	const page = (data: Row[]) => ({
		data,
		pagination: { total: data.length, limit: 100, offset: 0, hasMore: false },
	});
	const empty = () => ({
		data: [],
		nextCursor: null,
		hasMore: false,
		observedAt: stamp(),
	});
	const metadataOf = (row: Request) => row.request.metadata as Row;
	// Away periods by person, and two questions for Sam to walk cover with.
	const away = new Map<
		string,
		{ from: string; until: string; coverUserId: string }
	>();
	const person = (userId: string) => {
		const member = members.find((row) => row.userId === userId);
		return {
			userId,
			name: member?.name ?? "A teammate",
			canAnswer: member?.role === "owner" || member?.role === "admin",
		};
	};
	[
		["Which day suits the pricing review, Tuesday or Thursday?", null],
		[
			"Can you sign in to the sample billing account again?",
			"It needs a sign-in or a secret.",
		],
	].forEach(([subject, stays], index) => {
		const id = uid(170, index + 1);
		createdRequests.set(id, {
			...requests[0]!,
			request: {
				...requests[0]!.request,
				id,
				subject,
				prompt: subject,
				requestedFromId: SAMPLE_MEMBER.userId,
				state: "open",
				resolvedAt: null,
				metadata: { sampleData: true, coverSample: true, sampleStays: stays },
			},
			effectiveState: "open",
			canRespond: true,
			responseCount: 0,
			card: requests[0]!.card,
		});
	});
	const coverOf = (row: Request, viewer: string) => {
		const askedId = String(row.request.requestedFromId);
		const period = away.get(askedId);
		const now = stamp();
		if (
			!period ||
			period.from > now ||
			period.until <= now ||
			row.effectiveState !== "open" ||
			(viewer !== askedId && viewer !== period.coverUserId)
		)
			return undefined;
		const cover = person(period.coverUserId);
		return {
			awayUserId: askedId,
			awayName: person(askedId).name,
			coverUserId: cover.userId,
			coverName: cover.name,
			until: period.until,
			covering: viewer === cover.userId,
			stays: !cover.canAnswer
				? "Only an owner or admin can answer for someone else."
				: ((metadataOf(row).sampleStays as string | null) ?? null),
		};
	};
	const viewFor = (row: Request, viewer: string): Row => {
		const cover = coverOf(row, viewer);
		return {
			...view(row),
			...(cover
				? {
						cover,
						canRespond: row.canRespond && !(cover.covering && cover.stays),
					}
				: {}),
		};
	};
	const awayState = (viewer: string) => {
		const period = away.get(viewer);
		return {
			away: period
				? {
						from: period.from,
						until: period.until,
						cover: person(period.coverUserId),
					}
				: null,
			covering: [...away]
				.filter(([, p]) => p.coverUserId === viewer && p.until > stamp())
				.map(([userId, p]) => ({
					userId,
					name: person(userId).name,
					until: p.until,
					canAnswer: person(viewer).canAnswer,
				})),
			teammates: members
				.filter((row) => row.userId !== viewer)
				.map((row) => person(String(row.userId))),
		};
	};
	h["userSettings/getAwayCover"] = (_input, _origin, _guest, samplePerson) =>
		awayState(viewerId(samplePerson));
	h["userSettings/setAwayCover"] = (
		input: {
			away: { from: string; until: string; coverUserId: string } | null;
		},
		_origin,
		_guest,
		samplePerson,
	) => {
		const viewer = viewerId(samplePerson);
		if (input.away) away.set(viewer, input.away);
		else away.delete(viewer);
		return awayState(viewer);
	};

	const visibleInInbox = (row: Request) => {
		const followThrough = metadataOf(row).followThrough as Row | undefined;
		return (
			row.effectiveState !== "open" ||
			typeof followThrough?.snoozedUntil !== "string" ||
			followThrough.snoozedUntil <= stamp()
		);
	};
	const view = (row: Request): Row => ({
		request: row.request,
		effectiveState: row.effectiveState,
		canRespond: row.canRespond,
		canCancel: false,
		workItem: null,
		responseCount: row.responseCount,
	});
	const isCreatedRequest = (row: Request) =>
		createdRequests.has(String(row.request.id));
	const viewerId = (samplePerson?: string) => samplePerson ?? "dev-operator";
	const canRead = (row: Request, samplePerson?: string) =>
		isCreatedRequest(row)
			? [row.request.creatorId, row.request.requestedFromId].includes(
					viewerId(samplePerson),
				) ||
				!!coverOf(row, viewerId(samplePerson)) ||
				responses.get(String(row.request.id))?.respondedById ===
					viewerId(samplePerson)
			: !samplePerson;
	const openRequest = (id: string, samplePerson?: string) => {
		const row = find(id);
		if (!canRead(row, samplePerson))
			throw new RpcError("NOT_FOUND", "Sample request not found");
		return row;
	};
	h["workInteractions/create"] = (
		value: {
			kind: string;
			projectId: string;
			requestedFrom: { type: string; id: string };
			subject: string;
			prompt: string;
			reason?: string;
			metadata: Row;
		},
		_origin,
		_guest,
		samplePerson,
	) => {
		const packet = CoverageHandoffSchema.safeParse(
			value?.metadata?.coverageHandoff,
		).data;
		const review = RecommendationReviewSchema.safeParse(value?.metadata).data;
		const reviewSources = review?.decisionSources.map((source) => {
			const output = list(state, "outputs").find(
				(file) =>
					file.id === source.id &&
					file.workspaceId === review.recommendationWorkspaceId &&
					file.currentRevisionId === source.revisionId,
			);
			if (!output)
				throw new RpcError("BAD_REQUEST", "Choose current saved versions");
			return { ...source, title: String(output.title), fileKind: output.kind };
		});
		const coverage = packet && value.kind === "coordination";
		const recommendation =
			review &&
			value.kind === "question" &&
			reviewSources?.[0]?.fileKind === "document" &&
			reviewSources[1]?.fileKind === "sheet";
		const comparison = value.metadata?.documentComparison as
			| { outputId: string; base: number; earlier: number; part: number }
			| undefined;
		const comparedFile =
			comparison &&
			list(state, "outputs").find(
				(file) => file.id === comparison.outputId && file.kind === "document",
			);
		const documentQuestion =
			value.kind === "question" &&
			comparison &&
			comparedFile &&
			list(state, "workspaceProjects").some(
				(link) =>
					link.workspaceId === comparedFile.workspaceId &&
					link.projectId === value.projectId &&
					link.status === "active",
			) &&
			Number.isSafeInteger(comparison.part) &&
			comparison.part > 0 &&
			comparison.earlier < comparison.base &&
			[comparison.earlier, comparison.base].every((revision) =>
				list(state, "outputRevisions").some(
					(row) =>
						row.outputId === comparedFile.id && row.revision === revision,
				),
			);
		if (
			(!coverage && !recommendation && !documentQuestion) ||
			value.requestedFrom?.type !== "user" ||
			!ctx.projects.some(({ id }) => id === value.projectId)
		)
			throw new RpcError(
				"BAD_REQUEST",
				"Choose a sample project and valid source versions",
			);
		const creator = members.find(
			({ userId }) => userId === viewerId(samplePerson),
		);
		const recipient = members.find(
			({ userId }) => userId === value.requestedFrom.id,
		);
		if (
			!creator ||
			!recipient ||
			creator === recipient ||
			recipient.status !== "active"
		)
			throw new RpcError(
				"FORBIDDEN",
				"Choose a different active sample teammate",
			);
		const id = packet?.id ?? crypto.randomUUID();
		const old = createdRequests.get(id);
		if (packet && old) {
			const oldPacket = CoverageHandoffSchema.parse(
				metadataOf(old).coverageHandoff,
			);
			if (
				old.request.creatorId !== creator.userId ||
				old.request.requestedFromId !== recipient.userId ||
				old.request.projectId !== value.projectId ||
				old.request.subject !== value.subject ||
				old.request.prompt !== value.prompt ||
				JSON.stringify(oldPacket) !== JSON.stringify(packet)
			)
				throw new RpcError(
					"CONFLICT",
					"Sample handoff already exists with different details",
				);
			return old.request;
		}
		const row: Request = {
			...requests[0]!,
			request: {
				id,
				orgId,
				workItemId: null,
				caseId: null,
				projectId: value.projectId,
				kind: value.kind,
				subject: value.subject,
				prompt: value.prompt,
				requestedFromType: "user",
				requestedFromId: recipient.userId,
				creatorType: "user",
				creatorId: creator.userId,
				creatorSessionId: null,
				state: "open",
				requestedAt: stamp(),
				dueAt: null,
				expiresAt: null,
				resolvedAt: null,
				version: 1,
				metadata: packet
					? { coverageHandoff: packet }
					: documentQuestion
						? { documentComparison: comparison, reason: value.reason }
						: {
								...review,
								decisionSources: reviewSources?.map(
									({ fileKind: _kind, ...source }) => source,
								),
							},
			},
			effectiveState: "open",
			canRespond: true,
			responseCount: 0,
			askedBy: String(creator.name),
		};
		createdRequests.set(id, row);
		return row.request;
	};

	h["workInteractions/snooze"] = (input: {
		requestId: string;
		expectedVersion: number;
		until: string;
	}) => {
		const row = find(input.requestId);
		if (
			!row.canRespond ||
			row.request.version !== input.expectedVersion ||
			!(Date.parse(input.until) > Date.now())
		)
			throw new Error("Sample card changed or invalid wake time");
		const metadata = metadataOf(row);
		metadata.followThrough = {
			...(metadata.followThrough as Row | undefined),
			snoozedUntil: new Date(input.until).toISOString(),
		};
		return row.request;
	};
	h["workInteractions/listInbox"] = (
		input: {
			projectId?: string;
			states?: string[];
			decisionKind?: string;
		},
		_origin,
		_guest,
		samplePerson,
	) => ({
		data: [...createdRequests.values(), ...requests]
			.filter(
				(row) =>
					(isCreatedRequest(row)
						? row.request.requestedFromId === viewerId(samplePerson) ||
							coverOf(row, viewerId(samplePerson))?.covering
						: !samplePerson) &&
					visibleInInbox(row) &&
					(!input?.projectId || row.request.projectId === input.projectId) &&
					(!input?.states || input.states.includes(row.effectiveState)) &&
					!input?.decisionKind,
			)
			.map((row) => viewFor(row, viewerId(samplePerson))),
		nextCursor: null,
		hasMore: false,
		observedAt: stamp(),
	});
	h["workInteractions/listOutbox"] = (
		input: { states?: string[]; projectId?: string; kinds?: string[] },
		_origin,
		_guest,
		samplePerson,
	) => ({
		...empty(),
		data: [...createdRequests.values()]
			.filter(
				(row) =>
					row.request.creatorId === viewerId(samplePerson) &&
					(!input?.projectId || input.projectId === row.request.projectId) &&
					(!input?.kinds || input.kinds.includes(String(row.request.kind))) &&
					(!input?.states || input.states.includes(row.effectiveState)),
			)
			.map((row) => ({ ...view(row), canRespond: false })),
	});
	h["workInteractions/get"] = (
		{ requestId }: { requestId: string },
		_origin,
		_guest,
		samplePerson,
	) => {
		const row = openRequest(requestId, samplePerson);
		const saved = responses.get(requestId) ?? response(row);
		const cover = coverOf(row, viewerId(samplePerson));
		return {
			...(cover ? { cover } : {}),
			request: row.request,
			effectiveState: row.effectiveState,
			canRespond:
				row.canRespond &&
				(!isCreatedRequest(row) ||
					row.request.requestedFromId === viewerId(samplePerson) ||
					(!!cover?.covering && !cover.stays)),
			canCancel: false,
			latestDraft: null,
			responses: {
				data: row.responseCount ? [saved] : [],
				nextCursor: null,
				hasMore: false,
			},
		};
	};
	h["workInteractions/respond"] = (
		input: {
			requestId: string;
			expectedRequestVersion?: number;
			responseKind: string;
			body: string;
			resolvesRequest: boolean;
			metadata?: Row;
		},
		_origin,
		_guest,
		samplePerson,
	) => {
		const row = openRequest(input.requestId, samplePerson);
		const cover = coverOf(row, viewerId(samplePerson));
		const covering = !!cover?.covering && !cover.stays;
		if (
			isCreatedRequest(row) &&
			metadataOf(row).coverSample &&
			(!row.canRespond ||
				(!covering && row.request.requestedFromId !== viewerId(samplePerson)))
		)
			throw new RpcError("FORBIDDEN", "This sample question is not yours");
		if (
			isCreatedRequest(row) &&
			!metadataOf(row).coverSample &&
			(!row.canRespond ||
				row.request.requestedFromId !== viewerId(samplePerson) ||
				!input.resolvesRequest ||
				(metadataOf(row).coverageHandoff !== undefined
					? input.responseKind !== "coordination_update"
					: input.responseKind !== "answer" ||
						!input.body.trim() ||
						!RecommendationAnswerSchema.safeParse(input.metadata?.cardAction)
							.success))
		)
			throw new RpcError(
				"FORBIDDEN",
				"Only the sample recipient can respond with a valid answer",
			);
		if (
			input.expectedRequestVersion !== undefined &&
			input.expectedRequestVersion !== row.request.version
		)
			throw new Error("Sample card version changed");
		const saved = response(row, {
			id: uid(169, responses.size + 1),
			responseKind: input.responseKind,
			body: input.body,
			resolvesRequest: input.resolvesRequest,
			respondedAt: stamp(),
			respondedById: viewerId(samplePerson),
			metadata: {
				...input.metadata,
				...(covering
					? {
							coveredFor: {
								userId: cover.awayUserId,
								name: cover.awayName,
							},
						}
					: {}),
			},
		});
		responses.set(row.request.id as string, saved);
		row.request.version = (row.request.version as number) + 1;
		if (input.resolvesRequest) {
			row.request.state = row.effectiveState = "resolved";
			row.request.resolvedAt = stamp();
			row.canRespond = false;
			row.responseCount = 1;
		}
		return { request: row.request, response: saved };
	};

	const deckCard = (row: Request, viewer = "dev-operator") => ({
		presentation: metadataOf(row).cardPresentation,
		id: row.request.id,
		kind: row.request.kind === "coordination" ? "question" : "decision",
		label: row.request.subject,
		project: row.request.projectId,
		urgency: row.request.kind === "coordination" ? "now" : "later",
		decision: metadataOf(row).decisionDeck ?? null,
		source: "sample-data",
		requestedAt: row.request.requestedAt,
		dueAt: null,
		score: row.rank,
		interaction: viewFor(row, viewer),
	});
	h["attention/listDeckCards"] = (_input, _origin, _guest, samplePerson) => {
		const cards = [...createdRequests.values(), ...requests]
			.filter(
				(row) =>
					row.canRespond &&
					visibleInInbox(row) &&
					(isCreatedRequest(row)
						? row.request.kind === "question" &&
							(row.request.requestedFromId === viewerId(samplePerson) ||
								(!!coverOf(row, viewerId(samplePerson))?.covering &&
									!coverOf(row, viewerId(samplePerson))?.stays))
						: !samplePerson),
			)
			.map((row) => deckCard(row, viewerId(samplePerson)));
		return { cards, count: cards.length, complete: true, observedAt: stamp() };
	};
	h["attention/getDeckCard"] = (
		{ cardId }: { cardId: string },
		_origin,
		_guest,
		samplePerson,
	) => deckCard(openRequest(cardId, samplePerson), viewerId(samplePerson));

	// Card text edits keep a revision trail, as the product does.
	const revisions = new Map<string, Row[]>();
	const revisionFor = (
		row: Request,
		body: string,
		revision: number,
		cause: string,
		instruction: string | null,
	): Row => ({
		id: uid(173, requests.indexOf(row) * 100 + revision),
		orgId,
		requestId: row.request.id,
		revision,
		body,
		proposal: null,
		cause,
		actorType: cause === "initial" ? "tedi" : "user",
		actorId: cause === "initial" ? row.request.creatorId : "dev-operator",
		actorSessionId: null,
		instruction,
		responseId: null,
		field: null,
		anchors: null,
		anchorsResolved: null,
		summary: instruction,
		keptHunks: null,
		learningEventId: null,
		parentRevision: revision > 1 ? revision - 1 : null,
		createdAt: stamp(),
	});
	const history = (row: Request): Row[] => {
		const id = row.request.id as string;
		if (!revisions.has(id))
			revisions.set(id, [revisionFor(row, row.card.story, 1, "initial", null)]);
		return revisions.get(id)!;
	};
	h["attention/retireDeckCard"] = (input: {
		requestId: string;
		expectedRequestVersion: number;
		reason: "reviewed" | "not_useful";
		note: string;
	}) => {
		const row = find(input.requestId);
		if (
			!row.canRespond ||
			row.request.version !== input.expectedRequestVersion ||
			!row.card.informational
		)
			throw new Error("Sample card changed or needs individual review");
		const trail = history(row);
		const revision = trail.length + 1;
		const curation: DeckCurationState = {
			schema: "tedix.deck-curation.v1",
			status: "cancelled",
			revision,
			draftBody: row.card.story,
			successorId: null,
			penalty: 0,
			reason: input.note,
			evidenceRefs: [],
			model: null,
			exampleIds: [],
			retirement: { reason: input.reason, workItemId: null },
		};
		trail.push(
			revisionFor(
				row,
				row.card.story,
				revision,
				"agent_rewrite",
				JSON.stringify(curation),
			),
		);
		metadataOf(row).curation = curation;
		row.request.state = row.effectiveState = "cancelled";
		row.request.resolvedAt = stamp();
		row.request.version = input.expectedRequestVersion + 1;
		row.canRespond = false;
		return {
			requestId: input.requestId,
			reason: input.reason,
			revision,
			undo: {
				requestId: input.requestId,
				expectedRequestVersion: row.request.version,
				expectedRevision: revision,
				restoreRevision: revision - 1,
			},
		};
	};
	const revise = (input: {
		requestId: string;
		expectedRequestVersion?: number;
		expectedRevision?: number;
		body?: string;
		restoreRevision?: number;
		summary?: string;
	}) => {
		const row = find(input.requestId);
		const trail = history(row);
		if (row.effectiveState === "cancelled") {
			if (
				!input.restoreRevision ||
				row.request.version !== input.expectedRequestVersion ||
				trail.length !== input.expectedRevision
			)
				throw new Error("Sample card cannot be restored at this revision");
			row.request.state = row.effectiveState = "open";
			row.request.resolvedAt = null;
			row.canRespond = true;
			delete metadataOf(row).curation;
		}
		const body =
			input.body ??
			(trail.find((item) => item.revision === input.restoreRevision)?.body as
				| string
				| undefined);
		if (!body) throw new Error("Sample revision body required");
		const revision = revisionFor(
			row,
			body,
			trail.length + 1,
			input.restoreRevision ? "restore" : "human_edit",
			input.summary ?? null,
		);
		trail.push(revision);
		row.request.version = (row.request.version as number) + 1;
		metadataOf(row).cardContent = body;
		(metadataOf(row).decisionDeck as { preview: { body: string } }).preview = {
			body,
		};
		return revision;
	};
	h["workInteractions/cardHistory"] = ({
		requestId,
	}: {
		requestId: string;
	}) => ({
		revisions: [...history(find(requestId))].reverse(),
		styleRules: [],
		nextBeforeRevision: null,
		pending: null,
	});
	h["workInteractions/reviseCard"] = revise;
	h["workInteractions/requestCardChanges"] = (input: {
		requestId: string;
		instruction: string;
	}) => {
		const row = find(input.requestId);
		const current = String(metadataOf(row).cardContent);
		const body = /short|brief|concise/i.test(input.instruction)
			? (current.split(/(?<=[.!?])\s+/)[0] ?? current)
			: current;
		revise({
			requestId: input.requestId,
			body: `${body}\n\nEditor note (sample data): ${input.instruction}`,
			summary: input.instruction,
		});
		return row.request;
	};

	// Learning: the facts above are the lessons; events stay in memory.
	const events: Row[] = [];
	h["learningFeedback/model"] = () =>
		sampleLearningModel(ctx.knowledge, events.length);
	h["learningFeedback/listInteractions"] = () => ({
		events,
		nextCursor: null,
		hasMore: false,
	});
	h["learningFeedback/recordDeckRoutings"] = () => ({ recorded: 0 });
	h["learningFeedback/recordInteraction"] = (input: Row) => {
		const event = {
			...input,
			id: uid(170, events.length + 1),
			organizationId: orgId,
			actorType: "user",
			actorId: "dev-operator",
			tediId: input.tediId ?? null,
			clientEventId: input.clientEventId ?? uid(170, events.length + 1),
			signalClass: input.signalClass ?? "quality",
			scopeKind: "personal",
			scopeId: "dev-operator",
			metadata: input.metadata ?? {},
			occurredAt: input.occurredAt ?? stamp(),
			createdAt: stamp(),
		};
		events.push(event);
		return { event, duplicate: false };
	};
	h["agentTurnTriage/listLessons"] = () => ({
		lessons: ctx.knowledge.map((fact) => ({
			id: fact.id,
			text: fact.content,
			addedAt: fact.updatedAt,
			fromCallerFeedback: true,
			evidence: {
				version: 1,
				supportCount: 4,
				state: "live",
				sources: [{ kind: "correction", id: fact.id, quote: fact.title }],
			},
			learnedFrom: {
				replies: 4,
				lastReplyAt: fact.updatedAt,
				fromCaller: true,
			},
		})),
	});

	// Feed, with its dates shifted onto today.
	const feed = shiftDemoDates(feedData, packMeta.anchor, nowMs);
	const tediId = (name: string) =>
		ctx.tedis.find((tedi) => tedi.name === name)?.id ?? null;
	// A varied week: a person's note, a run of agent commits that collapses,
	// a failure, and older days for the day headers.
	const extraActivity: {
		authorType: string;
		authorId: unknown;
		harness?: string;
		eventType?: string;
		disposition?: string;
		title: string;
		body: string;
		createdAt: string;
	}[] = [
		{
			authorType: "user",
			authorId: "dev-operator",
			title: "Supplier payments",
			body: "Maya asked Reconciler to hold supplier payments until Friday. Two invoices still wait for signed receipts.",
			createdAt: at(0, 25),
		},
		{
			authorType: "tedi",
			authorId: tediId("On-call"),
			eventType: "attempt.failed",
			disposition: "accepted",
			title: "Payments status check",
			body: "On-call could not reach the payments status page. It retries in 30 minutes.",
			createdAt: at(0, 70),
		},
		...[
			"Codex shipped the checkout retry fix.",
			"Codex shipped clearer price-alert emails.",
			"Codex shipped the kettle stock badge.",
			"Codex shipped faster order history.",
		].map((body, i) => ({
			authorType: "external_agent",
			authorId: null,
			harness: "codex",
			title: body.replace(/^Codex shipped /, ""),
			body,
			createdAt: at(1, 120 + i * 9),
		})),
		{
			authorType: "tedi",
			authorId: tediId("Reconciler"),
			title: "September close",
			body: "Reconciler closed the September books. 412 invoices matched; 3 went to Alex for a second look.",
			createdAt: at(3, 200),
		},
	];
	h["workItems/listActivity"] = () => ({
		events: [
			...feed.map((event, i) => ({
				id: uid(171, i + 1),
				workItemId: uid(172, i + 1),
				workItemTitle: event.title,
				workItemDisposition: "completed",
				eventType: "work.completed",
				authorType: "tedi",
				authorId: ctx.tedis.find((tedi) => tedi.name === event.agent)?.id,
				agentHarness: null,
				agentSession: null,
				settlement: null,
				body: event.body,
				metadata: { sampleData: true },
				createdAt: event.createdAt,
			})),
			...extraActivity.map((event, i) => ({
				id: uid(171, 100 + i),
				workItemId: uid(172, 100 + i),
				workItemTitle: event.title,
				workItemDisposition: event.disposition ?? "completed",
				eventType: event.eventType ?? "work.completed",
				authorType: event.authorType,
				authorId: event.authorId,
				agentHarness: event.harness ?? null,
				agentSession: null,
				settlement: null,
				body: event.body,
				metadata: { sampleData: true },
				createdAt: event.createdAt,
			})),
		].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
		nextCursor: null,
		truncated: false,
	});
	// Settled delegations as older producers stored them: outcome codes, ids
	// and "Failed: <code>" stamps that Activity must show in plain words.
	const results = [
		{
			title: "Run the certification for draft",
			failureReason: "partial_result",
			summary:
				"Failed: partial_result\n\nDelegated tedi returned a partial result (reported_partial; The tedi reported a partial result). The Work Item remains incomplete. Recovery: continue or re-dispatch the same work order, then attach fresh terminal proof.",
		},
		{
			title:
				"Copy skill 4f1c2a90-3b7d-4e21-9a55-0c8e7d6b1f42 (Forum Scout) into the pilot workspace",
			failureReason: "partial_result",
			summary:
				"Failed: partial_result\n\nDelegated tedi reported Outcome: needs_follow_up. The Work Item remains incomplete. Update skill 7d2e9b14-6a03-4c8f-b1d2-5e9f0a3c8b67 with the new schedule.",
		},
		{
			title: "Refresh the supplier price list",
			failureReason: "delegation_failed",
			summary:
				"Failed: delegation_failed\n\nDelegated tedi reported failure (provider_error; provider error sealed the turn).",
		},
	].map((result, i) => ({
		attempt: {
			id: uid(173, i + 1),
			orgId,
			workItemId: uid(174, i + 1),
			executorType: "tedi",
			executorId: ctx.tedis[0]?.id ?? uid(175, 1),
			executorSessionId: null,
			externalSessionKey: null,
			runtimeState: "failed",
			outcome: "failed",
			runId: null,
			admissionId: null,
			attemptNumber: 1,
			startedAt: at(i, 200),
			heartbeatAt: at(i, 190),
			expiresAt: null,
			finishedAt: at(i, 180),
			summary: result.summary,
			metadata: { failureReason: result.failureReason, sampleData: true },
		},
		workItem: {
			id: uid(174, i + 1),
			title: result.title,
			projectId: ctx.projects[0]?.id ?? null,
			disposition: "accepted",
			workKind: "coding",
			riskLevel: "low",
			priority: "normal",
			accountableOwnerType: null,
			accountableOwnerId: null,
		},
		laneState: null,
	}));
	h["workItems/listAttemptProjection"] = (input?: { live?: boolean }) => ({
		data: input?.live ? [] : results,
		nextCursor: null,
		hasMore: false,
		observedAt: stamp(),
	});
	h["workApprovals/listInbox"] = empty;
	h["tediApprovals/list"] = () => page([]);
	h["members/listMembers"] = (input?: {
		search?: string;
		role?: string;
		status?: string;
	}) => {
		const query = input?.search?.trim().toLowerCase();
		return page(
			members.filter(
				(member: Row) =>
					(!input?.role || member.role === input.role) &&
					(!input?.status || member.status === input.status) &&
					(!query ||
						[member.name, member.email].some(
							(value) =>
								typeof value === "string" &&
								value.toLowerCase().includes(query),
						)),
			),
		);
	};
	h["members/getMember"] = (input: { memberId: string }) => {
		const member = members.find((row) => row.id === input.memberId);
		if (!member) throw new Error("Member not found");
		return { data: member };
	};
	const removals: (Row & {
		items: HandoverItem[];
		scheduleChanges?: RemovalSchedule[];
		checks?: RemovalCheck[];
	})[] = [];
	h["members/listRemovals"] = ({
		limit,
		offset,
		role,
		search,
	}: {
		limit: number;
		offset: number;
		role?: string;
		search?: string;
	}) => {
		const matches = removals.filter(
			(record) =>
				(!role || record.role === role) &&
				(!search ||
					`${record.name} ${record.email}`
						.toLowerCase()
						.includes(search.trim().toLowerCase())),
		);
		return {
			data: matches
				.slice(offset, offset + limit)
				.map(({ items, ...record }) => record),
			pagination: {
				total: matches.length,
				limit,
				offset,
				hasMore: offset + limit < matches.length,
			},
		};
	};
	h["members/getRemoval"] = ({ removalId }: { removalId: string }) => {
		const record = removals.find((row) => row.id === removalId);
		if (!record) throw new Error("Removal record not found");
		return record;
	};
	h["members/recordRemovalCheck"] = ({
		removalId,
		result,
	}: {
		removalId: string;
		result: RemovalCheckInput;
	}) => {
		const record = removals.find((row) => row.id === removalId);
		if (!record) throw new Error("Removal record not found");
		const saved = {
			...result,
			recordedAt: stamp(),
			recordedBy: String(owner.name ?? owner.email),
		};
		record.checks = [
			...(record.checks ?? []).filter((row) => row.check !== result.check),
			saved,
		];
		return saved;
	};
	const demoOwnership = new Map([
		[
			members[1]!.id,
			{
				openTasks: 2,
				privateWorkspaces: 1,
				privateFiles: 3,
				tedis: 1,
				connections: 1,
				shareLinks: 2,
				repeatingTasks: 1,
			},
		],
	]);
	const demoSchedules: RemovalSchedule[] = [
		{
			schedule: { kind: "tedi", host: "stock-assistant", id: "weekly-stock" },
			title: "Weekly stock review",
			source: "Stock assistant",
			status: "needs_authorization",
			nextRunAt: new Date(Date.now() + DAY_MS).toISOString(),
			canAuthorize: true,
		},
		{
			schedule: { kind: "skill", id: "supplier-digest" },
			title: "Supplier digest",
			source: "Skill schedule",
			status: "needs_authorization",
			nextRunAt: new Date(Date.now() + 2 * DAY_MS).toISOString(),
			canAuthorize: false,
		},
	];
	const departingMemberId = members[1]!.id;
	h["members/removalPreview"] = (input: { memberId: string }) => {
		const member = members.find((row) => row.id === input.memberId);
		if (!member || member.status === "left")
			throw new Error("Member not found");
		const schedules = member.id === departingMemberId ? demoSchedules : [];
		const outstanding = schedules.filter(
			(row) => row.status === "needs_authorization",
		);
		const counts = demoOwnership.get(member.id);
		return {
			counts: counts
				? { ...counts, repeatingTasks: outstanding.length }
				: {
						openTasks: 0,
						privateWorkspaces: 0,
						privateFiles: 0,
						tedis: 0,
						connections: 0,
						shareLinks: 0,
						repeatingTasks: 0,
					},
			items: {
				transfers: counts
					? [
							...departureTasks
								.filter((task) => task.accountableOwnerId === member.userId)
								.map(({ id, title }) => ({ id, title, kind: "task" as const })),
							{ id: "stock-tedi", title: "Stock assistant", kind: "tedi" },
							{ kind: "workspace", hiddenCount: counts.privateWorkspaces },
							{ kind: "file", hiddenCount: counts.privateFiles },
							{ kind: "shareLink", hiddenCount: counts.shareLinks },
						]
					: [],
				needsAccount: [],
			},
			reviewedInventory: `sample-${member.id}`,
			recipients: members
				.filter((row) => row.id !== member.id && row.status === "active")
				.map((row) => ({
					memberId: row.id,
					name: row.name ?? row.email,
					email: row.email,
				})),
			blockedByRepeatingTasks: outstanding.length > 0,
			repeatingTaskDetails: schedules,
		};
	};
	h["members/changeRemovalSchedule"] = ({
		memberId,
		change,
	}: {
		memberId: string;
		change: RemovalScheduleChange;
	}) => {
		const schedule =
			memberId === departingMemberId
				? demoSchedules.find((row) => row.schedule.id === change.schedule.id)
				: undefined;
		if (!schedule || schedule.status !== "needs_authorization")
			throw new Error("This repeating task changed.");
		if (
			change.action === "authorize" &&
			(!schedule.canAuthorize || !change.instructions)
		)
			throw new Error("Enter instructions for the new account.");
		schedule.status = change.action === "pause" ? "paused" : "authorized";
		if (change.action === "pause") schedule.nextRunAt = null;
		schedule.canAuthorize = false;
		return schedule;
	};
	h["members/removeMember"] = (input: {
		memberId: string;
		newOwnerMemberId?: string;
		reviewedInventory?: string;
	}) => {
		const index = members.findIndex((row) => row.id === input.memberId);
		const member = members[index];
		if (!member || member.status === "left")
			throw new Error("Member not found");
		if (member.role === "owner")
			throw new Error(
				"Cannot remove organization owner. Transfer ownership first.",
			);
		if (
			member.id === departingMemberId &&
			demoSchedules.some((row) => row.status === "needs_authorization")
		)
			throw new Error(
				"Authorize or pause the repeating tasks before removing this member.",
			);
		const counts = demoOwnership.get(member.id);
		const items: HandoverItem[] = [];
		if (counts) {
			const recipient = members.find(
				(row) =>
					row.id === input.newOwnerMemberId &&
					row.id !== member.id &&
					row.status === "active",
			);
			if (!recipient || input.reviewedInventory !== `sample-${member.id}`)
				throw new Error("Review the inventory and choose a new owner.");
			demoOwnership.set(recipient.id, counts);
			demoOwnership.delete(member.id);
			const newOwner = String(recipient.name ?? recipient.email);
			for (const task of departureTasks) {
				if (task.accountableOwnerId !== member.userId) continue;
				task.accountableOwnerId = String(recipient.userId);
				task.executorId = String(recipient.userId);
				items.push({ id: task.id, kind: "task", title: task.title, newOwner });
				if (task.stewardId === member.userId)
					items.push({
						id: task.id,
						kind: "taskStewardship",
						title: task.title,
						newOwner: null,
					});
			}
			items.push(
				{
					id: "suppliers",
					kind: "workspace",
					title: "Supplier review",
					newOwner,
				},
				{ id: "report", kind: "file", title: "Supplier report", newOwner },
				{ id: "notes", kind: "file", title: "Handover notes", newOwner },
				{ id: "stock", kind: "file", title: "Weekly stock list", newOwner },
				{ id: "stock-tedi", kind: "tedi", title: "Stock assistant", newOwner },
				{
					id: "warehouse",
					kind: "connection",
					title: "Warehouse account",
					newOwner,
				},
				{
					id: "report-link",
					kind: "shareLink",
					title: "Supplier report link",
					newOwner,
				},
				{
					id: "workspace-link",
					kind: "workspaceLink",
					title: "Supplier review link",
					newOwner,
				},
				{
					id: "schedule",
					kind: "repeatingTask",
					title: "Weekly stock review",
					newOwner,
				},
			);
		}
		if (member.status !== "invited") {
			removals.unshift({
				id: crypto.randomUUID(),
				memberId: member.id,
				name: member.name,
				email: member.email,
				role: member.role,
				removedAt: stamp(),
				removedBy: owner.name ?? owner.email,
				items,
				scheduleChanges: member.id === departingMemberId ? demoSchedules : [],
			});
		}
		if (member.status === "active" && counts) {
			const sample = requests[0]!;
			const followUp = items.filter((item) => item.kind === "taskStewardship");
			const taskLinks = followUp
				.map((item) => `- [${item.title}](/work/items/${item.id})`)
				.join("\n");
			requests.unshift({
				...sample,
				effectiveState: "open",
				canRespond: true,
				responseCount: 0,
				askedBy: "Tedix",
				rank: cardsData.length + 1,
				request: {
					...sample.request,
					id: member.id,
					projectId: null,
					kind: "coordination",
					subject: `Review what ${member.name ?? member.email} left behind`,
					prompt:
						"This person is no longer a member. Their work and files are still saved." +
						(taskLinks
							? `\n\nReview stewardship on these open tasks:\n\n${taskLinks}`
							: ""),
					creatorType: "system",
					creatorId: "tedix",
					requestedAt: stamp(),
					state: "open",
					resolvedAt: null,
					metadata: { schema: "tedix.member-departure.v1", sampleData: true },
				},
			});
		}
		member.status = "left";
		return {
			success: true,
			message: `Member ${member.email} removed from organization`,
		};
	};
	h["userProfile/getMine"] = (_input, _origin, _guest, samplePerson) => {
		const id = viewerId(samplePerson);
		const member = members.find((row) => row.userId === id) ?? owner;
		return {
			welcomeCompleted: true,
			revision: 1,
			updatedAt: stamp(),
			id,
			name: member.name,
			displayName: member.name,
			email: member.email,
			avatarUrl: null,
		};
	};

	// Feed and Deck, installed where the Work apps live.
	const gadgetTemplate = { ...list(state, "gadgets")[0]!, description: null };
	const gadgetRevisionTemplate = list(state, "gadgetRevisions")[0]!;
	state.gadgets = [];
	state.gadgetRevisions = [];
	for (const [i, role] of (["feed", "deck"] as const).entries()) {
		const id = uid(49, 10 + i);
		const revisionId = uid(50, 10 + i);
		list(state, "gadgets").push({
			...gadgetTemplate,
			id,
			name: role === "feed" ? "Activity" : "Decisions",
			workspaceId: workspaces[0]!.id,
			currentRevisionId: revisionId,
		});
		list(state, "gadgetRevisions").push({
			...gadgetRevisionTemplate,
			id: revisionId,
			gadgetId: id,
			manifest: {
				entry: `tedix:app/${role === "feed" ? "activity-feed" : "decision-deck"}`,
				capabilities: [],
				navigation: { work: role, workDefault: role === "feed" },
				config:
					role === "feed"
						? {
								version: 1,
								scope: "organization",
								projects: [],
								pageSize: 50,
								attentionBudget: 30,
								today: demoTodayConfig(String(leadTedi(0).id), "dev-operator"),
							}
						: { version: 1, limit: 100, examples: [], factorySources: [] },
			},
		});
	}
	list(state, "gadgets").push({
		...gadgetTemplate,
		id: uid(49, 12),
		name: "Office",
		workspaceId: workspaces[0]!.id,
		currentRevisionId: uid(50, 12),
	});
	list(state, "gadgetRevisions").push({
		...gadgetRevisionTemplate,
		id: uid(50, 12),
		gadgetId: uid(49, 12),
		manifest: {
			entry: "tedix:app/office",
			capabilities: [],
			config: { version: 1 },
		},
	});
	// The first app with its own code: Opportunity cards reads the Reddit
	// workspace's Opportunities sheet through a granted slot. The sheet, the
	// slot and the reviewer are data; the code is the same for every tenant.
	const opportunitiesOutputId = uid(64, 20);
	const opportunitiesRevisionId = uid(65, 20);
	list(state, "outputs").push({
		...outputTemplate,
		id: opportunitiesOutputId,
		workspaceId: workspaces[0]!.id,
		kind: "sheet",
		title: "Opportunities",
		currentRevisionId: opportunitiesRevisionId,
		createdAt: at(1),
		updatedAt: stamp(),
	});
	list(state, "outputRevisions").push({
		...revisionTemplate,
		id: opportunitiesRevisionId,
		outputId: opportunitiesOutputId,
		content: canonicalizeOutputContent({
			kind: "sheet",
			columns: ["#", "Source (link)", "Who", "Why (rule)", "Draft", "Useful?"],
			rows: cardsData
				.filter((card) => card.category === "Reddit")
				.slice(0, 8)
				.map((card, index) => [
					index + 1,
					`https://reddit.example/r/BuyItForLife/fable-${String(index + 1).padStart(2, "0")}`,
					card.agent,
					card.title,
					card.story,
					card.status === "decided" ? "yes" : "",
				]),
		}),
		createdAt: at(0),
	});
	list(state, "workspaceResources").push({
		id: uid(70, 1),
		organizationId: orgId,
		workspaceId: workspaces[0]!.id,
		slot: "opportunities",
		providerId: "tedix",
		connectionScope: "tenant",
		personalOwnerUserId: null,
		connectionInstanceId: null,
		providerAccess: { canRead: true, canWrite: false },
		requiredScopes: [],
		resourceType: "output",
		providerResourceId: opportunitiesOutputId,
		name: "Opportunities sheet",
		metadata: {},
		status: "active",
		createdByKind: "user",
		createdById: "dev-operator",
		createdAt: at(1),
		updatedAt: at(1),
		removedAt: null,
	});
	list(state, "gadgets").push({
		...gadgetTemplate,
		id: uid(49, 14),
		name: "Opportunity cards",
		description: "Review today's Reddit opportunities one card at a time.",
		workspaceId: workspaces[0]!.id,
		currentRevisionId: uid(50, 14),
	});
	list(state, "gadgetRevisions").push({
		...gadgetRevisionTemplate,
		id: uid(50, 14),
		gadgetId: uid(49, 14),
		manifest: opportunityCardsManifest,
	});
	list(state, "gadgets").push({
		...gadgetTemplate,
		id: demoWorkOutcomesId,
		name: "Work outcomes",
		description: workOutcomesManifest.description,
		workspaceId: workspaces[0]!.id,
		currentRevisionId: uid(50, 42),
	});
	list(state, "gadgetRevisions").push({
		...gadgetRevisionTemplate,
		id: uid(50, 42),
		gadgetId: demoWorkOutcomesId,
		manifest: workOutcomesManifest,
	});
	list(state, "gadgets").push({
		...gadgetTemplate,
		id: demoHolidayHandoffId,
		name: "Holiday handoff",
		description: holidayHandoffManifest.description,
		workspaceId: workspaces[0]!.id,
		currentRevisionId: uid(50, 43),
	});
	list(state, "gadgetRevisions").push({
		...gadgetRevisionTemplate,
		id: uid(50, 43),
		gadgetId: demoHolidayHandoffId,
		manifest: holidayHandoffManifest,
	});
	const registerRevisionId = uid(65, 44);
	const noticeDate = new Date(nowMs + 20 * DAY_MS).toISOString().slice(0, 10);
	list(state, "outputs").push({
		...outputTemplate,
		id: demoNoticeContractId,
		workspaceId: workspaces[0]!.id,
		title: "Sample print service agreement",
		kind: "document",
		currentRevisionId: uid(65, 45),
	});
	list(state, "outputRevisions").push({
		...revisionTemplate,
		id: uid(65, 45),
		outputId: demoNoticeContractId,
		content: canonicalizeOutputContent({
			kind: "document",
			blocks: [
				{
					type: "paragraph",
					text: "Fictional agreement for office printing services.",
				},
			],
		}),
	});
	const register = canonicalizeOutputContent({
		kind: "sheet",
		columns: [
			"Contract",
			"Notice date",
			"Recipient ID",
			"Muted",
			"Contract document",
		],
		rows: [
			["Sample equipment lease", "2020-10-31", "demo-former-teammate", "Yes"],
			["Sample support agreement", "2099-03-31", "demo-alex", "No"],
			["Sample office rental", "2099-06-15", null, "No"],
			["Sample invalid date", "2099-02-30", "demo-alex", "No"],
			["Sample copier lease", null, "demo-alex", "Yes"],
			["Sample today", "2028-01-01", "demo-alex", "No"],
			["Sample day 60", "2028-03-01", "demo-alex", "No"],
			["Sample yesterday", "2027-12-31", "demo-alex", "No"],
			["Sample day 61", "2028-03-02", "demo-alex", "No"],
			[
				"Sample print service agreement",
				noticeDate,
				"demo-alex",
				"No",
				`/outputs/${demoNoticeContractId}`,
			],
		],
	});
	if (register.kind === "sheet")
		register.workbook.sheets[0]!.name =
			contractRemindersManifest.config.settings.sheetName;
	list(state, "outputs").push({
		...outputTemplate,
		id: demoContractRegisterId,
		workspaceId: workspaces[0]!.id,
		title: "Sample contract register",
		kind: "sheet",
		currentRevisionId: registerRevisionId,
	});
	list(state, "outputRevisions").push({
		...revisionTemplate,
		id: registerRevisionId,
		outputId: demoContractRegisterId,
		content: register,
	});
	list(state, "workspaceResources").push({
		...list(state, "workspaceResources").find(
			(row) => row.slot === "opportunities",
		),
		id: uid(70, 44),
		slot: "register",
		providerAccess: { canRead: true, canWrite: true },
		providerResourceId: demoContractRegisterId,
		name: "Sample contract register",
	});
	list(state, "gadgets").push({
		...gadgetTemplate,
		id: demoContractRemindersId,
		name: contractRemindersManifest.config.settings.copy.title,
		description: contractRemindersManifest.description,
		workspaceId: workspaces[0]!.id,
		currentRevisionId: uid(50, 44),
	});
	list(state, "gadgetRevisions").push({
		...gadgetRevisionTemplate,
		id: uid(50, 44),
		gadgetId: demoContractRemindersId,
		manifest: contractRemindersManifest,
	});
	(state.gadgetCode as Record<string, unknown>) = {
		...((state.gadgetCode as Record<string, unknown>) ?? {}),
		[uid(50, 14)]: opportunityCardsApp,
		[uid(50, 44)]: Object.fromEntries(
			["client.js", "server.js", "reminder.ts"].map((name) => [
				name,
				readFileSync(
					new URL(
						`../src/runtime-apps/contract-reminders/${name}`,
						import.meta.url,
					),
					"utf8",
				),
			]),
		),
		[uid(50, 43)]: {
			"client.js": readFileSync(
				new URL(
					"../src/runtime-apps/holiday-handoff/client.js",
					import.meta.url,
				),
				"utf8",
			),
			"server.js": readFileSync(
				new URL(
					"../src/runtime-apps/holiday-handoff/server.js",
					import.meta.url,
				),
				"utf8",
			),
		},
		[uid(50, 42)]: {
			"client.js": readFileSync(
				new URL("../src/runtime-apps/work-outcomes/client.js", import.meta.url),
				"utf8",
			),
			"server.js": readFileSync(
				new URL("../src/runtime-apps/work-outcomes/server.js", import.meta.url),
				"utf8",
			),
		},
	};
	// A draft from chat waits in the app's Drafts view: its heading counts the
	// reviewed cards. Accepting it records the files as the next revision.
	const opportunityCardsRevision = list(state, "gadgetRevisions").find(
		(row) => row.id === uid(50, 14),
	)!;
	list(state, "collaborationProposals").push({
		id: uid(51, 14),
		organizationId: orgId,
		workspaceId: workspaces[0]!.id,
		documentType: "gadget",
		documentId: uid(49, 14),
		baseRevisionId: uid(50, 14),
		baseRevision: opportunityCardsRevision.revision,
		status: "open",
		sourceKind: "chat",
		sourceId: "demo-chat-opportunity-cards",
		content: {
			manifest: opportunityCardsRevision.manifest,
			files: {
				...opportunityCardsApp,
				"client.js": opportunityCardsApp["client.js"].replace(
					"${cards.length} opportunities for ${reviewer}",
					"${cards.filter((item) => state.verdicts.has(item.number)).length} of ${cards.length} reviewed · ${reviewer}",
				),
			},
		},
		sequence: 1,
		createdByKind: "tedi",
		createdById: "demo-tedi",
		createdAt: at(0, 30),
		updatedAt: at(0, 30),
		decisionRationale: null,
		decisionEvidenceRefs: [],
		decidedByKind: null,
		decidedById: null,
		decidedAt: null,
		mergeRationale: null,
		mergeEvidenceRefs: [],
		mergedByKind: null,
		mergedById: null,
		mergedAt: null,
		resultRevisionId: null,
		resultRevision: null,
	});
	// The read-only System map, reachable from the workspace like any app.
	list(state, "gadgets").push({
		...gadgetTemplate,
		id: uid(49, 13),
		name: "System map",
		workspaceId: workspaces[0]!.id,
		currentRevisionId: uid(50, 13),
	});
	list(state, "gadgetRevisions").push({
		...gadgetRevisionTemplate,
		id: uid(50, 13),
		gadgetId: uid(49, 13),
		manifest: {
			entry: "tedix:app/system-map",
			capabilities: [],
			config: { version: 1 },
		},
	});
	list(state, "gadgets").push({
		...gadgetTemplate,
		id: uid(49, 30),
		name: "Schedules",
		workspaceId: workspaces[0]!.id,
		currentRevisionId: uid(50, 30),
	});
	list(state, "gadgetRevisions").push({
		...gadgetRevisionTemplate,
		id: uid(50, 30),
		gadgetId: uid(49, 30),
		manifest: {
			entry: "tedix:app/schedules",
			description: "See reminders and automatic runs in one place.",
			capabilities: [],
			config: { version: 1 },
		},
	});
	return { builtAt };
}

export function sampleLearningModel(knowledge: Row[], eventCount: number) {
	return {
		asOf: new Date().toISOString(),
		weights: {
			personal: [],
			organization: [],
			time: [],
			urgency: [],
			priority: [],
			usefulness: [],
		},
		readiness: [],
		preferences: [],
		lessons: knowledge.map((fact) => ({
			id: fact.id,
			text: fact.content,
			classId: null,
		})),
		eventCount,
		receipts: [],
		config: {
			enabled: false,
			unchangedThreshold: 5,
			focusFeed: demoFeedPolicy,
			timezone: "Europe/Berlin",
		},
	};
}
