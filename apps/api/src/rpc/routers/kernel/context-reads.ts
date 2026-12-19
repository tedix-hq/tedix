import type { DbClient } from "@tedix/db/client";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { listKernelWorkflowCatalog } from "@tedix/db/queries/cognitive/skill-catalog";
import {
	summarizeTediSelectionPriors,
	type TediSelectionPrior,
} from "@tedix/db/queries/harness-version/subjects";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { listRationaleRecords } from "@tedix/db/queries/rationale-records/list";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { listWorkItems } from "@tedix/db/queries/work-items/work-item-lists";
import { selectKernelConversationIndexPage } from "./conversation-index-reads";
import { resolveKernelConversationAccess } from "../../../kernel/conversation-access";
import { readDraftPreferences } from "../../../services/decision-learning";
import { readConversationArtifactPins } from "../../../lib/conversation-artifact-pins";
import { createCacheTrace } from "../../../kernel/context-cache";
import {
	fetchActiveConversationCapabilities,
	safeRead,
} from "./context-app-capabilities";
import { readContextHistory } from "./context-history";
import {
	readMessageFacts,
	readRecentPeopleFacts,
	readStaticFacts,
} from "./context-memory";
import { DEFAULT_MAX_PROMPT_TOKENS } from "./context-prompt-limits";
import { readReferencedSkills } from "./context-skill-references";
import type {
	AssembleHomeContextOptions,
	KernelContext,
} from "./context-types";
import {
	mentionsWorkRequests,
	readOpenWorkRequests,
} from "./open-work-requests";
import {
	type ReferencedWorkItem,
	readReferencedWorkItems,
} from "./referenced-work-items";
import {
	getTediCapabilityCards,
	type TediCapabilityCard,
} from "./tedi-capabilities";
import { isKernelVisibleTedi } from "./tedi-availability";

/**
 * Whether the kernel surfaces per-tedi selection priors into the roster.
 * Default on: the `SELECTION_PRIOR_MIN_SAMPLE` floor keeps it inert until ledger
 * data accrues, so enabling it is zero-impact on a cold org. Set
 * `KERNEL_SELECTION_PRIORS=off` (or `false`/`0`) to hard-disable the read.
 */
function selectionPriorsEnabled(): boolean {
	const raw = (
		globalThis as { process?: { env?: Record<string, string | undefined> } }
	).process?.env?.KERNEL_SELECTION_PRIORS;
	if (raw === undefined) return true;
	const v = raw.trim().toLowerCase();
	return !(v === "off" || v === "false" || v === "0" || v === "no");
}

const WORK_ITEMS_LIMIT = 40;
// Terminal states are excluded so Home only sees live work.
const ACTIVE_WORK_ITEM_STATUSES = new Set(["proposed", "accepted"]);
const RATIONALE_LIMIT = 15;
// Query-scoped retrieval pool: read a wider candidate set, rank by relevance to
// the operator message, and fill the same bounded render slots. The prompt
// shape never grows — only what fills the slots changes (the docs-consistent
// scale answer: bounded card + retrieval behind the card, one LLM pass).
const WORKFLOW_CATALOG_POOL = 120;

/** Recent conversations rendered when the operator asks about them. */
const RECENT_CONVERSATIONS_LIMIT = 40;
const CONVERSATION_LIST_REQUEST_RE =
	/\b(?:conversations|chats|threads|chat history|my (?:conversation|chat|thread))\b/i;

export function kernelContextWorkItems(
	rows: Awaited<ReturnType<typeof listWorkItems>>,
): KernelContext["workItems"] {
	return rows
		.filter((item) => ACTIVE_WORK_ITEM_STATUSES.has(item.disposition))
		.slice(0, WORK_ITEMS_LIMIT)
		.map((item) => ({
			id: item.id,
			title: item.title,
			status: item.disposition,
			updatedAt: item.updatedAt,
		}));
}

/** Whether this message asks about the operator's conversations as a set. */
export function asksAboutConversations(message: string | undefined): boolean {
	return Boolean(message && CONVERSATION_LIST_REQUEST_RE.test(message));
}

/**
 * Chooses which of the person's own records Home reads before answering
 * (saved day, calendar, recent people, conversations, open requests). It
 * never changes the route, the tedi list or the reply.
 */
export function asksPersonalRecall(
	message: string | undefined,
	memberName?: string | null,
): boolean {
	if (
		!message ||
		!/\b(commit(?:ments?|ted|s)?|promis(?:e|ed|es)|meet(?:ings?)?|met|people|follow[ -]?ups?|priorities|schedule|calendar|week|days?)\b/i.test(
			message,
		)
	)
		return false;
	return (
		/\b(I|my|me|mine)\b/i.test(message) ||
		Boolean(
			memberName &&
			memberName.trim().length >= 2 &&
			message.toLowerCase().includes(memberName.trim().toLowerCase()),
		)
	);
}

export async function readHomeContextInputs(
	db: DbClient,
	organizationId: string,
	opts?: AssembleHomeContextOptions,
) {
	const descopeUserId = opts?.descopeUserId;
	const memberPromise = descopeUserId
		? safeRead(
				() => getMemberByUserId(db, organizationId, descopeUserId),
				undefined,
				"speaker",
			)
		: Promise.resolve(undefined);
	const personalRecallPromise = memberPromise.then(
		(member) =>
			member?.status === "active" &&
			asksPersonalRecall(opts?.operatorMessage, member.name),
	);
	const savedToday = personalRecallPromise.then((personalRecall) =>
		descopeUserId &&
		(personalRecall ||
			/\b(today|progress|purpose|goals?)\b/i.test(opts?.operatorMessage ?? ""))
			? import("./today-context")
					.then(({ readSavedToday }) =>
						readSavedToday(db, organizationId, descopeUserId),
					)
					.catch(() => null)
			: null,
	);
	const peopleFactsPromise = personalRecallPromise.then((personalRecall) =>
		personalRecall ? readRecentPeopleFacts(db, organizationId, opts?.now) : [],
	);
	const contextCache = opts?.contextCache;
	const cacheTrace = contextCache ? createCacheTrace() : undefined;
	// Cached entries resolve immediately inside the same parallel wave; a miss
	// runs the very same query the uncached path runs.
	const cached = <T>(key: string, read: () => Promise<T>): Promise<T> =>
		contextCache
			? contextCache.read(organizationId, key, read, cacheTrace)
			: read();
	const conversationId = opts?.conversationId;
	const maxPromptTokens = opts?.maxPromptTokens ?? DEFAULT_MAX_PROMPT_TOKENS;
	const extraPromptChars = Math.max(0, opts?.extraPromptChars ?? 0);
	const operatorMessage = opts?.operatorMessage;

	// Start every independent read in the first D1 wave. Capability cards still
	// depend on tedis + apps, but chaining that one read behind their promises
	// avoids holding unrelated work/fact/rationale/workflow/member/history reads
	// until the roster arrives. Production stage timings showed that the former
	// two-wave barrier cost 4.2s before the planner could start.
	const tediRowsPromise = safeRead(
		() => cached("tedis", () => getTedisByOrganization(db, organizationId)),
		[],
		"tedis",
	);
	const appRowsPromise = safeRead(
		() => cached("apps", () => getAppsByOrganization(db, organizationId)),
		[],
		"apps",
	);
	const personalCalendarPromise = Promise.all([
		personalRecallPromise,
		appRowsPromise,
	]).then(([personalRecall, apps]) =>
		personalRecall && opts?.readPersonalCalendar
			? safeRead(
					() => opts.readPersonalCalendar!(apps),
					"Calendar read unavailable",
					"personalCalendar",
				)
			: null,
	);
	// A person never sees another member's personal tedi in Home, whatever
	// they typed.
	const visibleTediRowsPromise = tediRowsPromise.then((rows) =>
		rows.filter(
			(tedi) =>
				isKernelVisibleTedi(tedi) &&
				(!descopeUserId ||
					tedi.scope !== "personal" ||
					tedi.ownerUserId === descopeUserId),
		),
	);

	// Tedis + apps are read once and reused here, so capability enrichment adds
	// only its own skills + policy-pack reads — no duplicate roster queries.
	const capabilityCardsPromise = Promise.all([
		visibleTediRowsPromise,
		appRowsPromise,
	]).then(([tedis, apps]) =>
		safeRead(
			() =>
				getTediCapabilityCards(db, organizationId, {
					tedis,
					apps,
					...(contextCache
						? { cache: { cache: contextCache, trace: cacheTrace } }
						: {}),
				}),
			[] as TediCapabilityCard[],
			"tediCapabilities",
		),
	);
	const messageFactsPromise = readMessageFacts(
		db,
		organizationId,
		operatorMessage,
	);
	const skillReferences = readReferencedSkills(
		db,
		organizationId,
		operatorMessage,
	);

	// Home has no conversation-list tool; the list rides in context instead,
	// only on turns that ask about it.
	const recentConversationsPromise = personalRecallPromise.then(
		async (personalRecall) => {
			if (!personalRecall && !asksAboutConversations(operatorMessage))
				return null;
			const rows = await safeRead(
				() =>
					selectKernelConversationIndexPage(db, {
						organizationId,
						cursor: null,
						limit: personalRecall ? 12 : RECENT_CONVERSATIONS_LIMIT,
					}),
				[],
				"recentConversations",
			);
			const cutoff = (opts?.now?.() ?? Date.now()) - 7 * 24 * 60 * 60 * 1000;
			const eligible = personalRecall
				? rows.filter(
						(row) =>
							row.lastMessageAt && Date.parse(row.lastMessageAt) >= cutoff,
					)
				: rows;
			const access = await Promise.all(
				eligible.map((row) =>
					resolveKernelConversationAccess(db, {
						organizationId,
						conversationId: row.conversationId,
						descopeUserId,
						required: "read",
					}),
				),
			);
			return eligible.filter((_, index) => access[index]?.allowed);
		},
	);
	const openWorkRequestsPromise = personalRecallPromise.then((personalRecall) =>
		descopeUserId && (personalRecall || mentionsWorkRequests(operatorMessage))
			? safeRead(
					() => readOpenWorkRequests(db, { organizationId, descopeUserId }),
					[],
					"openWorkRequests",
				)
			: null,
	);
	// Its own two serial reads overlap the first wave instead of following it.
	const draftPreferencesPromise = descopeUserId
		? readDraftPreferences(db, organizationId, descopeUserId)
		: Promise.resolve(null);

	const readsStartedAtMs = Date.now();
	const [
		visibleTediRows,
		appRows,
		capabilityCards,
		workItemsResult,
		factRows,
		rationaleResult,
		workflowCatalog,
		member,
		historyRead,
		selectionPriors,
		messageFacts,
		conversationCapabilities,
		conversationArtifactPins,
		referencedSkillRows,
		referencedWorkItems,
	] = await Promise.all([
		visibleTediRowsPromise,
		appRowsPromise,
		capabilityCardsPromise,
		opts?.canReadWorkItems === false
			? Promise.resolve([])
			: safeRead(
					() =>
						listWorkItems(db, {
							orgId: organizationId,
							limit: WORK_ITEMS_LIMIT,
						}),
					[],
					"workItems",
				),
		readStaticFacts(db, organizationId),
		safeRead(
			() =>
				listRationaleRecords(db, {
					orgId: organizationId,
					limit: RATIONALE_LIMIT,
				}),
			{ data: [], total: 0 },
			"rationale",
		),
		safeRead(
			() =>
				cached("workflows", () =>
					listKernelWorkflowCatalog(db, organizationId, {
						// Wider pool than the render cap — ranked down to
						// WORKFLOW_CATALOG_LIMIT by relevance to the operator message below.
						limit: WORKFLOW_CATALOG_POOL,
					}),
				),
			[] as { slug: string; title: string }[],
			"workflows",
		),
		memberPromise,
		readContextHistory(
			db,
			organizationId,
			conversationId,
			opts?.excludeMessageId,
		),
		// Per-tedi delegation success priors (one bounded indexed read). Gated by
		// KERNEL_SELECTION_PRIORS; fail-soft → empty Map leaves the roster as-is.
		selectionPriorsEnabled()
			? safeRead(
					() =>
						cached("selectionPriors", () =>
							summarizeTediSelectionPriors(db, { orgId: organizationId }),
						),
					new Map<string, TediSelectionPrior>(),
					"selectionPriors",
				)
			: Promise.resolve(new Map<string, TediSelectionPrior>()),
		messageFactsPromise,
		conversationId
			? safeRead(
					() =>
						fetchActiveConversationCapabilities(
							db,
							organizationId,
							conversationId,
						),
					[],
					"conversationCapabilities",
				)
			: Promise.resolve([] as KernelContext["conversationCapabilities"]),
		conversationId
			? safeRead(
					() =>
						readConversationArtifactPins(db, {
							organizationId,
							conversationId,
						}),
					[],
					"conversationArtifactPins",
				)
			: Promise.resolve([] as KernelContext["conversationArtifactPins"]),
		skillReferences.referencedSkillRowsPromise,
		opts?.canReadWorkItems === true
			? safeRead(
					() =>
						readReferencedWorkItems(db, {
							organizationId,
							message: operatorMessage,
						}),
					[] as ReferencedWorkItem[],
					"referencedWorkItems",
				)
			: Promise.resolve([] as ReferencedWorkItem[]),
	]);
	const recentConversationRows = await recentConversationsPromise;
	const openWorkRequests = await openWorkRequestsPromise;
	const contextReadsMs = Date.now() - readsStartedAtMs;
	return {
		descopeUserId,
		savedToday,
		peopleFactsPromise,
		cacheTrace,
		maxPromptTokens,
		extraPromptChars,
		operatorMessage,
		personalCalendarPromise,
		skillReferences,
		visibleTediRows,
		appRows,
		capabilityCards,
		workItemsResult,
		factRows,
		rationaleResult,
		workflowCatalog,
		member,
		historyRead,
		selectionPriors,
		messageFacts,
		conversationCapabilities,
		conversationArtifactPins,
		referencedSkillRows,
		referencedWorkItems,
		recentConversationRows,
		openWorkRequests,
		contextReadsMs,
		draftPreferencesPromise,
	};
}
