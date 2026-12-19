/**
 * Kernel — context assembly.
 *
 * Gathers a compact, token-bounded snapshot of org state (tedis, apps,
 * active work, top facts, recent rationale, speaker) for the Home route
 * planner, plus a bounded recent transcript of the active Home conversation
 * (read back from the canonical D1 ledger through the extracted
 * `@tedix/tedi-session` harness discipline — see `fetchConversationHistory`).
 * D1 reads and the optional personal-calendar read degrade independently.
 * Provider access remains bound to the admitted human request.
 */

import type { DbClient } from "@tedix/db/client";
import {
	deriveApprovalAuthority,
	kernelContextApps,
} from "./context-app-capabilities";
import { replayContextHistory } from "./context-history";
import { blendHomeMemoryFacts } from "./context-memory";
import { kernelContextWorkItems, readHomeContextInputs } from "./context-reads";
import { applyHomeContextBudget } from "./context-prompt-budget";
import { rankHomeContextCandidates } from "./context-relevance";
import { resolveReferencedSkills } from "./context-skill-references";
import type {
	AssembleHomeContextOptions,
	KernelContext,
} from "./context-types";

export async function assembleHomeContext(
	db: DbClient,
	organizationId: string,
	opts?: AssembleHomeContextOptions,
): Promise<KernelContext> {
	const {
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
	} = await readHomeContextInputs(db, organizationId, opts);
	const referencedSkills = resolveReferencedSkills(
		skillReferences,
		referencedSkillRows,
		operatorMessage,
	);

	const cardByTediId = new Map(
		capabilityCards.map((card) => [card.tediId, card]),
	);
	const tedis: KernelContext["tedis"] = visibleTediRows.map((tedi) => {
		const capability = cardByTediId.get(tedi.id);
		const prior = selectionPriors.get(tedi.id);
		return {
			id: tedi.id,
			slug: tedi.slug,
			name: tedi.displayName || tedi.name || tedi.slug,
			scope: tedi.scope,
			ownerUserId: tedi.ownerUserId,
			...(tedi.runtimeKind ? { role: tedi.runtimeKind } : {}),
			...(tedi.status ? { status: tedi.status } : {}),
			...(capability ? { capability } : {}),
			...(prior
				? {
						selectionPrior: {
							successRate: prior.successRate,
							total: prior.total,
						},
					}
				: {}),
		};
	});

	const apps = kernelContextApps(appRows);

	const workItems = kernelContextWorkItems(workItemsResult);

	const blendedFacts = blendHomeMemoryFacts(
		organizationId,
		factRows,
		await peopleFactsPromise,
		messageFacts,
	);

	const rationale: KernelContext["rationale"] = rationaleResult.data.map(
		(record) => ({
			action: record.action,
			...(record.category ? { category: record.category } : {}),
			...(record.outcome ? { outcome: record.outcome } : {}),
		}),
	);

	const speaker: KernelContext["speaker"] =
		member?.status === "active"
			? {
					...(member.role ? { role: member.role } : {}),
					...(member.email ? { email: member.email } : {}),
					approvalAuthority: deriveApprovalAuthority(member.role),
				}
			: null;

	const {
		rankedWorkflows,
		rankedTedis,
		rankedFacts,
		rankedRationale,
		rankingMs,
		rankingTimedOut,
		rankingSkipped,
	} = await rankHomeContextCandidates(
		workflowCatalog,
		tedis,
		blendedFacts,
		rationale,
		operatorMessage,
		opts,
	);
	// Internal fact IDs are used solely to validate the permutation; the prompt
	// keeps its existing shape and only receives visible content and confidence.
	const facts: KernelContext["facts"] = rankedFacts.map(
		({ text, confidence }) => ({
			text,
			...(typeof confidence === "number" ? { confidence } : {}),
		}),
	);

	const preferences = await draftPreferencesPromise;
	if (preferences) facts.unshift({ text: preferences });

	const history = replayContextHistory(
		historyRead,
		opts?.previousHistoryCheckpoint,
	);
	const draftCtx: KernelContext = {
		...(member?.status === "active" && descopeUserId
			? { operatorUserId: descopeUserId }
			: {}),
		savedToday: await savedToday,
		personalCalendar: await personalCalendarPromise,
		delegationAvailable: opts?.delegationAvailable,
		...(cacheTrace ? { cache: cacheTrace } : {}),
		tedis: rankedTedis,
		apps,
		workflows: rankedWorkflows,
		conversationCapabilities,
		conversationArtifactPins,
		workItems,
		...(referencedWorkItems.length > 0 ? { referencedWorkItems } : {}),
		...(recentConversationRows
			? {
					recentConversations: recentConversationRows.map((row) => ({
						id: row.conversationId,
						title: row.title ?? null,
						lastMessageAt: row.lastMessageAt ?? null,
					})),
				}
			: {}),
		...(openWorkRequests ? { openWorkRequests } : {}),
		facts,
		rationale: rankedRationale,
		speaker,
		assemblyTimings: {
			contextReadsMs,
			rankingMs,
			rankingTimedOut,
			rankingSkipped,
		},
		...history,
		// On draftCtx deliberately, so `estimateContextChars` — which renders the
		// context — measures the injected procedure as part of the real prompt
		// and the compaction trigger fires against it like any other section.
		...(referencedSkills ? { referencedSkills } : {}),
	};

	return applyHomeContextBudget(
		draftCtx,
		maxPromptTokens,
		extraPromptChars,
		operatorMessage,
		historyRead,
		opts,
	);
}
