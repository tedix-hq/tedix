import type { AgentLessonEntry } from "@tedix/api-contract/schemas/agent-session-lessons";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import type { Rule } from "@tedix/api-contract/schemas/rules";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "./kumo/collapsible";
import { useQuery } from "@tanstack/react-query";
import { useState, type ComponentType, type ReactNode } from "react";
import { RunLinkChip, type CardRunLinkProps } from "./chat-cards";
import type {
	CuriositySource,
	CuriosityStatus,
	Fact,
} from "@tedix/api-contract/schemas/memory-graph";
import { MemoryConsolidationSchema } from "@tedix/api-contract/schemas/memory-observations";
import { osQuery } from "@/lib/os-query-options";
import {
	formatPercent,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	MEMORY_PAGE_SIZE,
	MEMORY_RECENT_LIMIT,
	MEMORY_TABS,
	filterMemoryRows,
	memoryPage,
	memoryText,
	workflowRunLinkId,
	type MemorySearch,
	type MemoryTableRow,
} from "@/lib/memory-browser";
import { Button } from "./kumo/button";
import { Input } from "./kumo/input";
import { Pagination } from "./kumo/pagination";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
	SheetDescription,
} from "./kumo/sheet";
import {
	Table,
	TableHeader,
	TableHead,
	TableBody,
	TableRow,
	TableCell,
} from "./kumo/table";
import { KumoTabs } from "./kumo/tabs";
import { Text } from "./kumo/text";
import { LoadError } from "./kumo/alert";
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from "./kumo/empty";
import { ListSkeleton } from "./list-skeleton";
import { LessonEffectiveness } from "./lesson-effectiveness";
import {
	collapseWhitespace,
	MemoryHealthFindingsSection,
} from "./memory-health-findings";
import { MemoryCausalChain } from "./memory-causal-chain";
import { MemoryFactRevisions } from "./memory-fact-revisions";
import { MemoryRelatedFacts, type RelatedFact } from "./memory-related-facts";
import { ObservationEvidence } from "./memory-observations";
import { MemoryRuleActions, MemoryRuleWriter } from "./memory-rule-editor";
import { MemorySimilarDecisions } from "./memory-similar-decisions";

type Row = MemoryTableRow & { details: ReactNode };

const CURIOSITY_STATUS_LABELS: Record<CuriosityStatus, string> = {
	queued: "Queued",
	exploring: "Exploring",
	completed: "Completed",
	deferred: "Deferred",
};

const CURIOSITY_SOURCE_LABELS: Record<CuriositySource, string> = {
	gap_detection: "Gap detection",
	adjacent_domain: "Adjacent topic",
	cross_tedi: "Another tedi",
	human_request: "Requested by a person",
	self_test: "Self test",
	reflection: "Reflection",
};

function MemoryRunEvidence({
	runId,
	LinkComponent,
}: {
	runId: string | null;
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	const workflowRunId = workflowRunLinkId(runId);
	if (!workflowRunId) return null;
	return (
		<div className="[&_a]:min-h-11">
			<RunLinkChip runId={workflowRunId} LinkComponent={LinkComponent} />
		</div>
	);
}

function Choice({
	label,
	value,
	choices,
	onChange,
	disabled = false,
}: {
	label: string;
	value: string;
	choices: { value: string; label: string }[];
	onChange: (value: string) => void;
	disabled?: boolean;
}) {
	return (
		<Select
			disabled={disabled}
			value={value}
			onValueChange={(value) => {
				if (value !== null) onChange(value);
			}}
		>
			<SelectTrigger aria-label={label} className="w-full min-w-0">
				<SelectValue>
					{choices.find((choice) => choice.value === value)?.label}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{choices.map((choice) => (
					<SelectItem key={choice.value} value={choice.value}>
						{choice.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

function FactDetails({
	fact,
	onWalk,
}: {
	fact: Fact;
	onWalk: (fact: RelatedFact) => void;
}) {
	useOsFormattingPreferences();
	const consolidated = MemoryConsolidationSchema.safeParse(
		fact.metadata?.consolidation,
	).success;
	return (
		<div className="grid gap-4">
			{consolidated ? (
				<ObservationEvidence fact={fact} />
			) : (
				<Text className="whitespace-pre-wrap wrap-anywhere">
					{fact.content}
				</Text>
			)}
			<Text weight="medium">Supporting records and history</Text>
			<Text tone="secondary">
				Created:{" "}
				{fact.createdAt ? absoluteTime(fact.createdAt) : "Not recorded"}
			</Text>
			<Text tone="secondary">
				Last verified:{" "}
				{fact.lastVerifiedAt
					? absoluteTime(fact.lastVerifiedAt)
					: "Not recorded"}
			</Text>
			<MemoryRelatedFacts factId={fact.id} onOpen={onWalk} />
			<MemoryFactRevisions factId={fact.id} />
			{fact.metadata && !consolidated && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Additional source data
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<pre className="whitespace-pre-wrap wrap-anywhere type-tedix-caption">
							{JSON.stringify(fact.metadata, null, 2)}
						</pre>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</div>
	);
}

function MemoryRuleDetails({
	lesson,
	rule,
	evidenceStatus,
}: {
	lesson: AgentLessonEntry;
	rule?: Rule;
	evidenceStatus: ReactNode;
}) {
	return (
		<div className="grid gap-4">
			<Text className="whitespace-pre-wrap wrap-anywhere">{lesson.text}</Text>
			{rule && (
				<>
					<Text tone="secondary">
						{rule.scope === "personal" ? "Personal" : "Team"} rule ·{" "}
						{rule.state} · {rule.origin === "written" ? "written" : "mined"} ·
						Revision {rule.revision}
					</Text>
					{rule.reason && <Text tone="secondary">Why: {rule.reason}</Text>}
					<MemoryRuleActions key={rule.revision} rule={rule} />
				</>
			)}
			{evidenceStatus ?? (
				<Collapsible>
					<CollapsibleDefaultTrigger className="min-h-11">
						Evidence
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<div className="grid gap-3 pt-2">
							{lesson.evidence?.sources.length ? (
								lesson.evidence.sources.map((source) => (
									<blockquote
										key={`${source.kind}:${source.id}`}
										className="m-0 border-l border-kumo-line pl-4"
									>
										{collapseWhitespace(source.quote) !==
											collapseWhitespace(lesson.text) && (
											<Text className="whitespace-pre-wrap wrap-anywhere">
												{source.quote}
											</Text>
										)}
										<Text
											role="caption"
											tone="secondary"
											className="wrap-anywhere"
										>
											{source.kind}: {source.id}
										</Text>
									</blockquote>
								))
							) : (
								<Text tone="secondary">No source quotes recorded.</Text>
							)}
							<Text tone="secondary">
								{lesson.learnedFrom
									? `${lesson.learnedFrom.replies} decisions cited`
									: "No decision history recorded."}
							</Text>
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</div>
	);
}

function factRow(fact: Fact, onWalk: (fact: RelatedFact) => void): Row {
	return {
		id: fact.id,
		title: fact.summary,
		body: fact.content,
		source: fact.source ?? "Not recorded",
		updated: fact.updatedAt ?? fact.createdAt ?? null,
		confidence: fact.confidence,
		domain: fact.domainId,
		details: <FactDetails fact={fact} onWalk={onWalk} />,
	};
}

export function decisionRow(record: RationaleRecord): Row {
	return {
		id: record.id,
		title: record.action,
		body: record.rationale ?? "",
		source: sentenceCase(record.outcomeStatus),
		updated: record.completedAt ?? record.createdAt,
		confidence: record.confidence,
		details: (
			<div className="grid gap-4">
				<Text className="wrap-anywhere">{record.rationale}</Text>
				<Text>Outcome: {sentenceCase(record.outcomeStatus)}</Text>
				{record.outcome && <Text>{record.outcome}</Text>}
				<MemoryCausalChain key={record.id} decisionId={record.id} />
				<MemorySimilarDecisions decisionId={record.id} />
				<Collapsible>
					<CollapsibleDefaultTrigger className="min-h-11">
						Evidence
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<pre className="whitespace-pre-wrap wrap-anywhere type-tedix-caption">
							{JSON.stringify(record.evidence, null, 2)}
						</pre>
					</CollapsibleDefaultContent>
				</Collapsible>
				<MemoryRunEvidence runId={record.runId} />
				{record.proofRef && (
					<Text className="wrap-anywhere">Proof: {record.proofRef.ref}</Text>
				)}
			</div>
		),
	};
}

export function MemoryBrowser({
	search,
	onSearch,
}: {
	search: MemorySearch;
	onSearch: (patch: Partial<MemorySearch>) => void;
}) {
	useOsFormattingPreferences();
	// A related fact may not be on the current page, so keep what the walk returned.
	const [walked, setWalked] = useState<RelatedFact | null>(null);
	const factView =
		search.tab === "observations" ||
		search.tab === "stale" ||
		search.tab === "contradictions" ||
		search.tab === "gaps";
	const facts = useQuery({
		...osQuery.memoryGraph.browse.queryOptions({
			input: {
				view: factView
					? (search.tab as "observations" | "stale" | "contradictions" | "gaps")
					: "observations",
				search: search.q || undefined,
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
	const rules = useQuery({
		...osQuery.rules.list.queryOptions({
			input: { limit: MEMORY_RECENT_LIMIT, offset: 0 },
		}),
		enabled: search.tab === "rules",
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
			input: { limit: MEMORY_RECENT_LIMIT },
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
	let rows: Row[] = [];
	const walkToFact = (fact: RelatedFact) => {
		setWalked(fact);
		onSearch({ detail: fact.id });
	};
	if (factView)
		rows = (facts.data?.facts ?? []).map((fact) => factRow(fact, walkToFact));
	if (search.tab === "rules") {
		const evidence = new Map(
			(lessons.data?.lessons ?? []).map((lesson) => [lesson.id, lesson]),
		);
		const evidenceStatus = lessons.isError ? (
			<LoadError
				title="Rule evidence is unavailable"
				error={lessons.error}
				onRetry={() => void lessons.refetch()}
				retrying={lessons.isFetching}
			/>
		) : lessons.isPending ? (
			<Text role="caption" tone="secondary">
				Loading rule evidence…
			</Text>
		) : null;
		rows = (rules.data?.rules ?? []).map((rule) => ({
			id: rule.id,
			body: rule.text,
			source: `${rule.state} · ${rule.origin}`,
			updated: rule.updatedAt ?? rule.createdAt,
			confidence: null,
			details: (
				<MemoryRuleDetails
					lesson={
						evidence.get(rule.id) ?? {
							id: rule.id,
							text: rule.text,
							addedAt: rule.createdAt,
							learnedFrom: null,
							evidence: null,
						}
					}
					rule={rule}
					evidenceStatus={evidenceStatus}
				/>
			),
		}));
	}
	if (search.tab === "knowledge")
		rows = (knowledge.data?.entries ?? []).map((entry) => ({
			id: entry.id,
			title: entry.title,
			body: entry.content,
			source: entry.entryType,
			updated: entry.updatedAt ?? entry.createdAt ?? null,
			confidence: entry.confidence,
			domain: entry.domainId,
			details: (
				<div className="grid gap-4">
					<Text className="whitespace-pre-wrap wrap-anywhere">
						{entry.content}
					</Text>
					<Text weight="medium">Supporting records and history</Text>
					<Text>
						{entry.sourceCount} source facts · Revision {entry.revision}
					</Text>
					<Text className="wrap-anywhere">
						{entry.sourceFactIds?.join(", ") ?? "Source fact IDs not recorded."}
					</Text>
					{entry.revisionReasoning && <Text>{entry.revisionReasoning}</Text>}
					{entry.supersedesId && (
						<Text className="wrap-anywhere">
							Previous version: {entry.supersedesId}
						</Text>
					)}
				</div>
			),
		}));
	if (search.tab === "decisions")
		rows = (decisions.data?.data ?? []).map(decisionRow);
	if (search.tab === "curiosity")
		rows = (curiosity.data?.curiosityItems ?? []).map((item) => ({
			id: item.id,
			title: item.topic,
			body: item.reason,
			source: item.status,
			updated: item.updatedAt ?? item.createdAt ?? null,
			confidence: null,
			domain: item.domain,
			details: (
				<div className="grid gap-4">
					<Text>{item.reason}</Text>
					<Text>
						Topic: {item.domain} · Status:{" "}
						{CURIOSITY_STATUS_LABELS[item.status]}
					</Text>
					<Text>
						{item.factsLearned} facts learned · {item.gapsFound} open questions
						found
					</Text>
					<Text>Source: {CURIOSITY_SOURCE_LABELS[item.source]}</Text>
				</div>
			),
		}));
	const activeQuery = factView
		? facts
		: search.tab === "rules"
			? rules
			: search.tab === "knowledge"
				? knowledge
				: search.tab === "decisions"
					? decisions
					: curiosity;
	const walkedRow: Row | null =
		walked && walked.id === search.detail
			? {
					id: walked.id,
					title: walked.title,
					body: walked.body,
					source: "Not recorded",
					updated: null,
					confidence: walked.confidence,
					domain: null,
					details: (
						<div className="grid gap-4">
							<Text className="whitespace-pre-wrap wrap-anywhere">
								{walked.body}
							</Text>
							<MemoryRelatedFacts
								factId={walked.id}
								onOpen={(fact) => {
									setWalked(fact);
									onSearch({ detail: fact.id });
								}}
							/>
							<MemoryFactRevisions factId={walked.id} />
						</div>
					),
				}
			: null;
	const listed =
		rows.find((row) => row.id === search.detail) ??
		(factView ? walkedRow : null);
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
		(linkedFactRecord ? factRow(linkedFactRecord, walkToFact) : null) ??
		(linkedDecisionRecord ? decisionRow(linkedDecisionRecord) : null);
	const linkedDetail = openLinkedFact
		? linkedFact
		: openLinkedDecision
			? linkedDecision
			: null;
	const confidenceAvailable =
		search.tab !== "rules" && search.tab !== "curiosity";
	const filtered = factView
		? rows
		: filterMemoryRows(rows, {
				...search,
				confidence: confidenceAvailable ? search.confidence : "all",
				sort: confidenceAvailable ? search.sort : "updated",
			});
	const sourceText = (value: string) =>
		search.tab === "curiosity"
			? (CURIOSITY_STATUS_LABELS[value as CuriosityStatus] ??
				sentenceCase(value))
			: value.replaceAll("_", " ");
	const sourceLabel =
		search.tab === "decisions"
			? "Outcome"
			: search.tab === "knowledge"
				? "Type"
				: search.tab === "curiosity" || search.tab === "rules"
					? "Status"
					: "Source";
	const pageRows = factView ? rows : memoryPage(filtered, search.page);
	const hasNext = factView
		? facts.data?.nextOffset != null
		: (search.page + 1) * MEMORY_PAGE_SIZE < filtered.length;
	const label = MEMORY_TABS.find((tab) => tab.id === search.tab)!.label;
	const change = (patch: Partial<MemorySearch>) =>
		onSearch({ ...patch, page: 0, detail: "" });
	const sources = [...new Set(rows.map((row) => row.source))].sort();
	const hasFilters = Boolean(
		search.q || search.domain || search.source || search.confidence !== "all",
	);
	const description =
		search.tab === "stale"
			? "Review memories you can access that haven't been used in 60 days. Open a row to check its sources."
			: search.tab === "contradictions"
				? "Memories that disagree with another memory. One memory can conflict with several others."
				: search.tab === "gaps"
					? "Questions Tedix could not answer yet because supporting records are missing. Only memories you can access are listed."
					: factView
						? "Facts you can access. The counts above include every fact in the organization."
						: search.tab === "rules"
							? `Team and personal rules, including pending and retired ones. Search the latest ${MEMORY_RECENT_LIMIT} and open a rule to edit, approve or retire it.`
							: `Search and sort the latest ${MEMORY_RECENT_LIMIT} records. Open a memory for full text and supporting records.`;
	return (
		<section className="grid min-w-0 gap-4" aria-label="Memory browser">
			<KumoTabs
				aria-label="Memory sections"
				variant="underline"
				value={search.tab}
				onValueChange={(tab) =>
					change({
						tab: tab as MemorySearch["tab"],
						q: "",
						domain: "",
						source: "",
						confidence: "all",
						sort: "updated",
					})
				}
				tabs={MEMORY_TABS.map((tab) => ({
					value: tab.id,
					label: tab.label,
				}))}
			/>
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
						{search.tab === "rules" && <MemoryRuleWriter />}
						<div className="grid min-w-0 grid-cols-2 gap-2 lg:grid-cols-5">
							<div className="col-span-2">
								<Input
									aria-label={`Search ${label.toLowerCase()}`}
									placeholder="Search memories…"
									value={search.q}
									onChange={(event) => change({ q: event.target.value })}
								/>
							</div>
							{factView ? (
								<Choice
									label="Domain"
									value={search.domain}
									choices={[
										{ value: "", label: "All domains" },
										...(domains.data?.domains ?? []).map((domain) => ({
											value: domain.id,
											label: domain.name,
										})),
									]}
									onChange={(domain) => change({ domain })}
								/>
							) : (
								<Choice
									label={sourceLabel}
									value={search.source}
									choices={[
										{
											value: "",
											label: `All ${sourceLabel === "Status" ? "statuses" : `${sourceLabel.toLowerCase()}s`}`,
										},
										...sources.map((source) => ({
											value: source,
											label: sourceText(source),
										})),
									]}
									onChange={(source) => change({ source })}
								/>
							)}
							<Choice
								label="Confidence"
								disabled={!confidenceAvailable}
								value={confidenceAvailable ? search.confidence : "all"}
								choices={[
									{ value: "all", label: "Any confidence" },
									{ value: "80", label: "80% or higher" },
									{ value: "50", label: "50% or higher" },
								]}
								onChange={(confidence) =>
									change({
										confidence: confidence as MemorySearch["confidence"],
									})
								}
							/>
							<div className="col-span-2 lg:col-span-1">
								<Choice
									label="Sort memories"
									value={confidenceAvailable ? search.sort : "updated"}
									choices={[
										{ value: "updated", label: "Updated: newest" },
										...(confidenceAvailable
											? [{ value: "confidence", label: "Confidence: highest" }]
											: []),
									]}
									onChange={(sort) =>
										change({ sort: sort as MemorySearch["sort"] })
									}
								/>
							</div>
						</div>
						{hasFilters && (
							<div>
								<Button
									variant="ghost"
									onClick={() =>
										change({ q: "", domain: "", source: "", confidence: "all" })
									}
								>
									Clear filters
								</Button>
							</div>
						)}
					</div>
					{search.tab === "rules" && <LessonEffectiveness />}
					{activeQuery.isError && (
						<LoadError
							title={`${label} is unavailable`}
							error={activeQuery.error}
							onRetry={() => void activeQuery.refetch()}
							retrying={activeQuery.isFetching}
						/>
					)}
					{activeQuery.isPending ? (
						<ListSkeleton rows={5} />
					) : activeQuery.isError &&
					  activeQuery.data === undefined ? null : pageRows.length === 0 ? (
						<Empty appearance="quiet">
							<EmptyHeader>
								<EmptyTitle>No memories to show</EmptyTitle>
								<EmptyDescription>
									{hasFilters
										? "Try another search or clear the filters."
										: search.tab === "stale"
											? "Every memory you can access was used in the last 60 days."
											: "Memories appear here as your agents learn."}
								</EmptyDescription>
							</EmptyHeader>
						</Empty>
					) : (
						<Table className="w-full table-fixed" aria-label={label}>
							<TableHeader>
								<TableRow>
									<TableHead className="w-full sm:w-1/2">Memory</TableHead>
									<TableHead className="hidden sm:table-cell">
										{sourceLabel}
									</TableHead>
									<TableHead className="hidden sm:table-cell">
										Updated
									</TableHead>
									<TableHead className="hidden text-right sm:table-cell">
										Confidence
									</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{pageRows.map((row) => (
									<TableRow key={row.id}>
										<TableCell className="!whitespace-normal">
											<Button
												variant="ghost"
												multiline
												aria-label={`Open details: ${memoryText(row.title, row.body).line}`}
												className="w-full min-w-0 justify-start !p-0 text-left"
												onClick={() => onSearch({ detail: row.id })}
											>
												<span className="min-w-0">
													<span className="my-2 block line-clamp-2 wrap-anywhere">
														{memoryText(row.title, row.body).line}
													</span>
													<span className="block pb-2 wrap-anywhere text-kumo-subtle type-tedix-caption sm:hidden">
														{sourceText(row.source)} ·{" "}
														{row.updated
															? relativeTime(row.updated)
															: "Date unknown"}{" "}
														·{" "}
														{row.confidence === null
															? "Confidence not recorded"
															: formatPercent(row.confidence)}
													</span>
												</span>
											</Button>
										</TableCell>
										<TableCell className="hidden !whitespace-normal text-kumo-subtle wrap-anywhere sm:table-cell">
											{sourceText(row.source)}
										</TableCell>
										<TableCell className="hidden text-kumo-subtle sm:table-cell">
											{row.updated ? (
												<time
													dateTime={row.updated}
													title={absoluteTime(row.updated)}
												>
													{relativeTime(row.updated)}
												</time>
											) : (
												"—"
											)}
										</TableCell>
										<TableCell className="hidden text-right tabular-nums sm:table-cell">
											{row.confidence === null
												? "—"
												: formatPercent(row.confidence)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
					<Pagination
						className="flex-wrap items-center justify-between gap-2"
						page={search.page + 1}
						perPage={MEMORY_PAGE_SIZE}
						totalCount={factView ? undefined : filtered.length}
						hasNextPage={hasNext && !activeQuery.isFetching}
						setPage={(page) => onSearch({ page: page - 1, detail: "" })}
						labels={{ navigation: "Memory pages" }}
					>
						<Pagination.Info>
							{() =>
								`Page ${search.page + 1} · ${pageRows.length} memories${factView ? "" : ` of ${filtered.length} in this recent window`}`
							}
						</Pagination.Info>
						<Pagination.Controls controls="simple" />
					</Pagination>
					<Sheet
						open={selected !== null || linkedDetail !== null}
						onOpenChange={(open) => {
							if (!open) onSearch({ detail: "" });
						}}
					>
						<SheetContent size="lg">
							<SheetHeader>
								<SheetTitle>Memory details</SheetTitle>
								<SheetDescription className="pr-8 wrap-anywhere">
									{selected
										? (memoryText(selected.title, selected.body).title ??
											"Full text, supporting records and history")
										: ""}
								</SheetDescription>
							</SheetHeader>
							<div className="grid gap-4 px-4 pb-6 sm:px-6">
								{selected && (
									<Text tone="secondary" className="wrap-anywhere">
										{sourceText(selected.source)} ·{" "}
										{selected.updated
											? absoluteTime(selected.updated)
											: "Date not recorded"}
										{selected.confidence !== null
											? ` · ${formatPercent(selected.confidence)} confidence`
											: ""}
									</Text>
								)}
								{selected?.details}
								{!selected && linkedDetail?.isPending && (
									<div role="status" aria-label="Loading memory details">
										<ListSkeleton rows={2} />
									</div>
								)}
								{!selected && linkedDetail?.isError && (
									<LoadError
										title="Memory details are unavailable"
										error={linkedDetail.error}
										onRetry={() => void linkedDetail.refetch()}
									/>
								)}
								{!selected && linkedDetail?.isSuccess && (
									<Text tone="secondary">This memory is unavailable.</Text>
								)}
							</div>
						</SheetContent>
					</Sheet>
				</>
			)}
		</section>
	);
}
