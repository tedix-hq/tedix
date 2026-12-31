import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import {
	MEMORY_PAGE_SIZE,
	MEMORY_RECENT_LIMIT,
	MEMORY_TABS,
	memoryPage,
	type MemorySearch,
} from "@/lib/memory-browser";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";
import { osQuery } from "@/lib/os-query-options";
import { hasWords } from "@tedix/api-contract/utils/search-words";
import { LoadError } from "./kumo/alert";
import { Button } from "./kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "./kumo/collapsible";
import { KumoTabs } from "./kumo/tabs";
import { Text } from "./kumo/text";
import { LessonEffectiveness } from "./lesson-effectiveness";
import {
	filterRecentMemoryRows,
	MemoryBrowserFilters,
} from "./memory-browser-filters";
import { MemoryBrowserPanel } from "./memory-browser-panel";
import {
	curiosityRow,
	decisionRow,
	factRow,
	knowledgeRow,
	relatedFactRow,
	ruleRow,
	type MemoryBrowserRow,
} from "./memory-browser-rows";
import { MemoryHealthFindingsSection } from "./memory-health-findings";
import type { RelatedFact } from "./memory-related-facts";
import { MemoryRuleWriter } from "./memory-rule-editor";

export function MemoryBrowser({
	summary,
	search,
	onSearch,
}: {
	summary?: ReactNode;
	search: MemorySearch;
	onSearch: (patch: Partial<MemorySearch>) => void;
}) {
	// A related fact may not be on the current page, so keep what the walk returned.
	useOsLocale();
	const [walked, setWalked] = useState<RelatedFact | null>(null);
	const { tab } = search;
	// Search when the typing pauses, not on every letter.
	const [searched, setSearched] = useState(search.q || undefined);
	useEffect(() => {
		const timer = window.setTimeout(
			() => setSearched(search.q || undefined),
			250,
		);
		return () => window.clearTimeout(timer);
	}, [search.q]);
	const factView =
		tab === "observations" ||
		tab === "stale" ||
		tab === "contradictions" ||
		tab === "gaps";
	const facts = useQuery({
		...osQuery.memoryGraph.browse.queryOptions({
			input: {
				view: factView ? tab : "observations",
				search: searched,
				domainId: search.domain || undefined,
				minConfidence:
					search.confidence === "all"
						? undefined
						: Number(search.confidence) / 100,
				orderBy: search.sort,
				limit: MEMORY_PAGE_SIZE,
				offset: search.page * MEMORY_PAGE_SIZE,
			},
		}),
		enabled: factView,
	});
	const rules = useInfiniteQuery({
		...osQuery.rules.list.infiniteOptions({
			input: (offset: number) => ({
				limit: MEMORY_RECENT_LIMIT,
				offset,
				scope: search.ruleScope === "all" ? undefined : search.ruleScope,
				state: search.ruleState === "all" ? undefined : search.ruleState,
			}),
			initialPageParam: 0,
			getNextPageParam: (page) => page.nextOffset ?? undefined,
		}),
		enabled: search.tab === "rules",
	});
	// A text search must look through every rule, not only the pages shown.
	useLoadRemainingPages({
		...rules,
		hasNextPage: search.tab === "rules" && !!searched && rules.hasNextPage,
	});
	const lessons = useQuery({
		...osQuery.agentTurnTriage.listLessons.queryOptions({
			input: { limit: MEMORY_RECENT_LIMIT },
		}),
		enabled: search.tab === "rules",
	});
	const knowledge = useQuery({
		...osQuery.knowledge.list.queryOptions({
			input: { limit: MEMORY_RECENT_LIMIT },
		}),
		enabled: search.tab === "knowledge",
	});
	const decisions = useQuery({
		...osQuery.rationaleRecords.list.queryOptions({
			input: { limit: MEMORY_RECENT_LIMIT, search: searched },
		}),
		enabled: search.tab === "decisions",
	});
	const curiosity = useQuery({
		...osQuery.memoryGraph.optimize.backlog.queryOptions({
			input: { type: "curiosity", limit: MEMORY_RECENT_LIMIT },
		}),
		enabled: search.tab === "curiosity",
	});
	const domains = useQuery({
		...osQuery.memoryGraph.listDomains.queryOptions(),
		enabled: factView,
	});
	const walkToFact = (fact: RelatedFact) => {
		setWalked(fact);
		onSearch({ detail: fact.id });
	};
	const closeDetail = () => onSearch({ detail: "" });
	const openLinkedRule = search.tab === "rules" && !!search.detail;
	const linkedRule = useQuery({
		...osQuery.rules.get.queryOptions({ input: { ruleId: search.detail } }),
		enabled:
			openLinkedRule &&
			!rules.isPending &&
			!rules.data?.pages.some((page) =>
				page.rules.some((rule) => rule.id === search.detail),
			),
	});
	let linkedRuleRow: MemoryBrowserRow | null = null;
	let rows: MemoryBrowserRow[] = [];
	if (factView)
		rows = (facts.data?.facts ?? []).map((fact) =>
			factRow(fact, walkToFact, closeDetail),
		);
	if (search.tab === "rules") {
		const evidence = new Map(
			(lessons.data?.lessons ?? []).map((lesson) => [lesson.id, lesson]),
		);
		const evidenceStatus = lessons.isError ? (
			<LoadError
				title="The supporting records could not be loaded"
				error={lessons.error}
				onRetry={() => void lessons.refetch()}
				retrying={lessons.isFetching}
			/>
		) : lessons.isPending ? (
			<Text role="caption" tone="secondary">
				Loading supporting records…
			</Text>
		) : null;
		if (openLinkedRule && linkedRule.data) {
			linkedRuleRow = ruleRow(
				linkedRule.data,
				evidence.get(search.detail),
				evidenceStatus,
			);
		}
		// A rule that changes between two reads can appear on both pages.
		const listedRules = new Map(
			(rules.data?.pages ?? []).flatMap((page) =>
				page.rules.map((rule) => [rule.id, rule] as const),
			),
		);
		rows = [...listedRules.values()].map((rule) =>
			ruleRow(rule, evidence.get(rule.id), evidenceStatus),
		);
	}
	if (search.tab === "knowledge")
		rows = (knowledge.data?.entries ?? []).map(knowledgeRow);
	if (search.tab === "decisions")
		rows = (decisions.data?.data ?? []).map(decisionRow);
	if (search.tab === "curiosity")
		rows = (curiosity.data?.curiosityItems ?? []).map(curiosityRow);
	const activeQuery = factView
		? facts
		: search.tab === "rules"
			? rules
			: search.tab === "knowledge"
				? knowledge
				: search.tab === "decisions"
					? decisions
					: curiosity;
	const listed =
		rows.find((row) => row.id === search.detail) ??
		(factView && walked && walked.id === search.detail
			? relatedFactRow(walked, walkToFact)
			: null);
	const openLinkedFact = factView && !!search.detail;
	const openLinkedDecision = search.tab === "decisions" && !!search.detail;
	const linkedFact = useQuery({
		...osQuery.memoryGraph.browse.queryOptions({
			input: { view: "observations", factId: search.detail, limit: 1 },
		}),
		enabled: openLinkedFact && !listed && !facts.isPending,
	});
	const linkedDecision = useQuery({
		...osQuery.rationaleRecords.getById.queryOptions({
			input: { id: search.detail },
		}),
		enabled: openLinkedDecision && !listed && !decisions.isPending,
	});
	const linkedFactRecord = openLinkedFact
		? linkedFact.data?.facts[0]
		: undefined;
	const linkedDecisionRecord = openLinkedDecision
		? linkedDecision.data
		: undefined;
	const selected =
		listed ??
		linkedRuleRow ??
		(linkedFactRecord
			? factRow(linkedFactRecord, walkToFact, closeDetail)
			: null) ??
		(linkedDecisionRecord ? decisionRow(linkedDecisionRecord) : null);
	const linkedDetail = openLinkedFact
		? linkedFact
		: openLinkedDecision
			? linkedDecision
			: openLinkedRule
				? linkedRule
				: null;
	// Rules keep the server's order: what waits for approval comes first.
	const filtered = factView
		? rows
		: search.tab === "rules"
			? rows.filter((row) => hasWords(row.body, search.q))
			: filterRecentMemoryRows(rows, search);
	const pageRows = factView ? rows : memoryPage(filtered, search.page);
	const hasNext = factView
		? facts.data?.nextOffset != null
		: (search.page + 1) * MEMORY_PAGE_SIZE < filtered.length;
	// Nothing here: say which other section has the words, so nobody stops at an
	// empty list while the answer is one tab away.
	const lookElsewhere =
		!!searched && !activeQuery.isPending && pageRows.length === 0;
	const otherFacts = useQuery({
		...osQuery.memoryGraph.browse.queryOptions({
			input: {
				view: "observations",
				search: searched,
				limit: MEMORY_PAGE_SIZE,
				offset: 0,
			},
		}),
		enabled: lookElsewhere && search.tab !== "observations",
	});
	const otherDecisions = useQuery({
		...osQuery.rationaleRecords.list.queryOptions({
			input: { limit: 1, search: searched },
		}),
		enabled: lookElsewhere && search.tab !== "decisions",
	});
	const factCount = otherFacts.data?.facts.length ?? 0;
	const decisionCount = otherDecisions.data?.pagination.total ?? 0;
	const elsewhere = [
		...(lookElsewhere && search.tab !== "observations" && factCount
			? [
					{
						tab: "observations" as const,
						label: `${factCount}${otherFacts.data?.nextOffset == null ? "" : "+"} in What we know`,
					},
				]
			: []),
		...(lookElsewhere && search.tab !== "decisions" && decisionCount
			? [
					{
						tab: "decisions" as const,
						label: `${decisionCount} in Decisions`,
					},
				]
			: []),
	];
	const label = MEMORY_TABS.find((tab) => tab.id === search.tab)!.label;
	const change = (patch: Partial<MemorySearch>) =>
		onSearch({ ...patch, page: 0, detail: "" });
	const openTab = (tab: MemorySearch["tab"]) =>
		change({
			tab,
			domain: "",
			source: "",
			confidence: "all",
			sort: "updated",
			ruleScope: "all",
			ruleState: "all",
		});
	const hasFilters = Boolean(
		search.q ||
		search.domain ||
		search.source ||
		search.confidence !== "all" ||
		search.ruleScope !== "all" ||
		search.ruleState !== "all",
	);
	const description =
		search.tab === "stale"
			? "Review memories you can access that haven't been used in 60 days. Open a row to check its sources."
			: search.tab === "contradictions"
				? "Memories that disagree with another memory. One memory can conflict with several others."
				: search.tab === "gaps"
					? "Questions Tedix could not answer yet because supporting records are missing. Only memories you can access are listed."
					: factView
						? germanCopy(
								"Shared memories and memories from chats you can open. Select one to see its source or make a correction.",
								"Gemeinsame Erinnerungen und Erinnerungen aus Chats, die du öffnen kannst. Wähle eine aus, um die Quelle zu sehen oder sie zu korrigieren.",
							)
						: search.tab === "rules"
							? "Owners and admins can review new team rules and proposed changes. To retire a rule, open it and choose Retire."
							: search.tab === "decisions"
								? `Search every decision; the newest ${MEMORY_RECENT_LIMIT} matches are listed. Open one for the reason and supporting records.`
								: `Search and sort the latest ${MEMORY_RECENT_LIMIT} records. Open a memory for full text and supporting records.`;
	return (
		<section className="grid min-w-0 gap-4" aria-label="Memory browser">
			<KumoTabs
				aria-label="Memory sections"
				variant="underline"
				value={search.tab}
				onValueChange={(tab) => openTab(tab as MemorySearch["tab"])}
				tabs={MEMORY_TABS.map((tab) => ({
					value: tab.id,
					label: tab.label,
				}))}
			/>
			{summary}
			{search.tab === "health" ? (
				<MemoryHealthFindingsSection />
			) : (
				<>
					<div className="grid gap-3">
						<Text as="h2" role="section" className="sr-only">
							{label}
						</Text>
						<Text tone="secondary" className="m-0">
							{description}
						</Text>
						{search.tab === "rules" && (
							<Collapsible>
								<div className="flex flex-wrap items-center gap-4">
									<Button
										onClick={() =>
											change({
												q: "",
												ruleScope: "all",
												ruleState:
													search.ruleState === "pending" ? "all" : "pending",
											})
										}
									>
										{search.ruleState === "pending"
											? "Show all rules"
											: "Waiting for approval"}
									</Button>
									<CollapsibleDefaultTrigger>
										Write a rule
									</CollapsibleDefaultTrigger>
								</div>
								<CollapsibleDefaultContent keepMounted>
									<MemoryRuleWriter />
								</CollapsibleDefaultContent>
							</Collapsible>
						)}
						<MemoryBrowserFilters
							search={search}
							label={label}
							rows={rows}
							domains={factView ? (domains.data?.domains ?? []) : undefined}
							hasFilters={hasFilters}
							onChange={change}
						/>
					</div>
					<MemoryBrowserPanel
						search={search}
						label={label}
						onSearch={onSearch}
						hasFilters={hasFilters}
						elsewhere={elsewhere}
						onOpenTab={openTab}
						pageRows={pageRows}
						totalCount={factView ? undefined : filtered.length}
						countedAs={search.tab === "rules" ? "loaded" : undefined}
						hasNext={hasNext}
						activeQuery={activeQuery}
						selected={selected}
						linkedDetail={linkedDetail}
					/>
					{search.tab === "rules" && rules.hasNextPage && (
						<div>
							<Button
								variant="secondary"
								disabled={rules.isFetchingNextPage}
								onClick={() => void rules.fetchNextPage()}
							>
								{rules.isFetchingNextPage
									? "Loading rules…"
									: "Load more rules"}
							</Button>
						</div>
					)}
					{search.tab === "rules" && <LessonEffectiveness />}
				</>
			)}
		</section>
	);
}
