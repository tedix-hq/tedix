import type { ReactNode } from "react";
import type { AgentLessonEntry } from "@tedix/api-contract/schemas/agent-session-lessons";
import type { KnowledgeEntry } from "@tedix/api-contract/schemas/knowledge-entry";
import type {
	CuriosityItem,
	CuriositySource,
	CuriosityStatus,
} from "@tedix/api-contract/schemas/memory-graph";
import type { BrowsedFact } from "@tedix/api-contract/schemas/memory-browser";
import { MemoryConsolidationSchema } from "@tedix/api-contract/schemas/memory-observations";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import type { Rule } from "@tedix/api-contract/schemas/rules";
import { sentenceCase, useOsFormattingPreferences } from "@/lib/format";
import { workflowRunLinkId, type MemoryTableRow } from "@/lib/memory-browser";
import { absoluteTime } from "@/lib/time";
import { RunLinkChip } from "./chat-cards";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "./kumo/collapsible";
import { Text } from "./kumo/text";
import { MemoryCausalChain } from "./memory-causal-chain";
import { plainDecisionText } from "@/lib/decision-text";
import { FactOrigin, factSource } from "./memory-fact-origin";
import { MemoryFactRevisions } from "./memory-fact-revisions";
import { collapseWhitespace } from "./memory-health-findings";
import { ObservationEvidence } from "./memory-observations";
import { MemoryRelatedFacts, type RelatedFact } from "./memory-related-facts";
import { usePersonNames } from "./memory-revision-details";
import { MemoryRuleActions } from "./memory-rule-editor";
import { MemorySimilarDecisions } from "./memory-similar-decisions";

export type MemoryBrowserRow = MemoryTableRow & {
	details: ReactNode;
	ruleAction?: "Review change" | "Review rule" | "Manage rule";
};

const CURIOSITY_STATUS_LABELS: Record<CuriosityStatus, string> = {
	queued: "Queued",
	exploring: "Exploring",
	completed: "Completed",
	deferred: "Deferred",
};

const CURIOSITY_SOURCE_LABELS: Record<CuriositySource, string> = {
	gap_detection: "A question without an answer",
	adjacent_domain: "Adjacent topic",
	cross_tedi: "Another tedi",
	human_request: "Requested by a person",
	self_test: "Tedix checking its own answers",
	reflection: "Looking back on past work",
};

export function curiosityStatusText(value: string) {
	return (
		CURIOSITY_STATUS_LABELS[value as CuriosityStatus] ?? sentenceCase(value)
	);
}

function FactDetails({
	fact,
	onWalk,
	onDeleted,
}: {
	fact: BrowsedFact;
	onWalk: (fact: RelatedFact) => void;
	onDeleted: () => void;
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
			<FactOrigin fact={fact} onDeleted={onDeleted} />
			{fact.lastVerifiedAt && (
				<Text tone="secondary">
					Last checked: {absoluteTime(fact.lastVerifiedAt)}
				</Text>
			)}
			<MemoryRelatedFacts factId={fact.id} onOpen={onWalk} />
			{/* Only what the whole organization shares keeps earlier versions. */}
			{(fact.visibility === "org" || fact.visibility === "shared") && (
				<MemoryFactRevisions factId={fact.id} />
			)}
			{fact.metadata && !consolidated && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Advanced: stored details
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

export function factRow(
	fact: BrowsedFact,
	onWalk: (fact: RelatedFact) => void,
	onDeleted: () => void,
): MemoryBrowserRow {
	return {
		id: fact.id,
		title: fact.summary,
		body: fact.content,
		source: factSource(fact),
		updated: fact.updatedAt ?? fact.createdAt ?? null,
		confidence: fact.confidence,
		domain: fact.domainId,
		details: <FactDetails fact={fact} onWalk={onWalk} onDeleted={onDeleted} />,
	};
}

export function relatedFactRow(
	fact: RelatedFact,
	onWalk: (fact: RelatedFact) => void,
): MemoryBrowserRow {
	return {
		id: fact.id,
		title: fact.title,
		body: fact.body,
		source: "Not recorded",
		updated: null,
		confidence: fact.confidence,
		domain: null,
		details: (
			<div className="grid gap-4">
				<Text className="whitespace-pre-wrap wrap-anywhere">{fact.body}</Text>
				<MemoryRelatedFacts factId={fact.id} onOpen={onWalk} />
				<MemoryFactRevisions factId={fact.id} />
			</div>
		),
	};
}

function ApprovedBy({ approval }: { approval: NonNullable<Rule["approval"]> }) {
	useOsFormattingPreferences();
	const people = usePersonNames(true);
	const name = people.get(approval.actorId) ?? "a person whose name is unknown";
	return (
		<Text tone="secondary" className="wrap-anywhere">
			Approved by {name}
			{approval.surface === "tedix_os" ? " in Tedix OS" : ""},{" "}
			{absoluteTime(approval.at)}
			{approval.surface ? "" : ". Where it was approved is not recorded."}
		</Text>
	);
}

/** Who approved a team rule, or that nobody can tell. */
function RuleApproval({ rule }: { rule: Rule }) {
	if (rule.scope !== "organization") return null;
	if (rule.approval) return <ApprovedBy approval={rule.approval} />;
	return rule.state === "active" || rule.state === "retired" ? (
		<Text tone="secondary">Approval not recorded</Text>
	) : null;
}

function MemoryRuleDetails({
	lesson: listedLesson,
	rule,
	evidenceStatus,
}: {
	lesson: AgentLessonEntry | undefined;
	rule: Rule;
	evidenceStatus: ReactNode;
}) {
	const people = usePersonNames(Boolean(rule.authorUserId));
	const author = rule.authorUserId ? people.get(rule.authorUserId) : undefined;
	// The evidence read covers only the newest approved rules.
	const lessonListed = listedLesson !== undefined;
	const lesson = listedLesson ?? {
		id: rule.id,
		text: rule.text,
		addedAt: rule.createdAt,
		learnedFrom: null,
		evidence: null,
	};
	return (
		<div className="grid gap-4">
			{(!rule.proposal || rule.proposal.text === rule.text) && (
				<Text className="whitespace-pre-wrap wrap-anywhere">{rule.text}</Text>
			)}
			<Text tone="secondary">
				{rule.scope === "personal" ? "Personal" : "Team"} rule ·{" "}
				{rule.held && rule.state === "active" ? "held" : rule.state} ·{" "}
				{rule.origin === "written"
					? `written by ${author ?? "a person"}`
					: "learned from work"}
			</Text>
			<RuleApproval rule={rule} />
			{rule.reason && <Text tone="secondary">Why: {rule.reason}</Text>}
			<MemoryRuleActions key={rule.revision} rule={rule} />
			{evidenceStatus ?? (
				<Collapsible>
					<CollapsibleDefaultTrigger className="min-h-11">
						Supporting records
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<div className="grid gap-3 pt-2">
							{!lessonListed ? (
								<Text tone="secondary">
									The supporting records for this rule are not on this page.
								</Text>
							) : lesson.evidence?.sources.length ? (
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
							{lessonListed && (
								<Text tone="secondary">
									{lesson.learnedFrom
										? `${lesson.learnedFrom.replies} decisions cited`
										: "No decision history recorded."}
								</Text>
							)}
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</div>
	);
}

export function ruleRow(
	rule: Rule,
	lesson: AgentLessonEntry | undefined,
	evidenceStatus: ReactNode,
): MemoryBrowserRow {
	return {
		id: rule.id,
		body: rule.text,
		ruleAction: rule.proposal
			? "Review change"
			: rule.state === "pending" || rule.held
				? "Review rule"
				: "Manage rule",
		source: `${rule.held && rule.state === "active" ? "held" : rule.state} · ${rule.origin}${rule.proposal ? " · change waiting" : ""}`,
		updated: rule.updatedAt ?? rule.createdAt,
		confidence: null,
		details: (
			<MemoryRuleDetails
				lesson={lesson}
				rule={rule}
				evidenceStatus={evidenceStatus}
			/>
		),
	};
}

export function decisionRow(record: RationaleRecord): MemoryBrowserRow {
	const outcomeStatus = sentenceCase(record.outcomeStatus);
	const workflowRunId = workflowRunLinkId(record.runId);
	return {
		id: record.id,
		title: record.action,
		body: plainDecisionText(record.rationale ?? ""),
		source: outcomeStatus,
		updated: record.completedAt ?? record.createdAt,
		confidence: record.confidence,
		details: (
			<div className="grid gap-4">
				<Text className="wrap-anywhere">
					{plainDecisionText(record.rationale ?? "")}
				</Text>
				<Text>Outcome: {outcomeStatus}</Text>
				{record.outcome && <Text>{record.outcome}</Text>}
				<MemoryCausalChain key={record.id} decisionId={record.id} />
				<MemorySimilarDecisions decisionId={record.id} />
				<Collapsible>
					<CollapsibleDefaultTrigger className="min-h-11">
						Advanced: supporting records
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<pre className="whitespace-pre-wrap wrap-anywhere type-tedix-caption">
							{JSON.stringify(record.evidence, null, 2)}
						</pre>
					</CollapsibleDefaultContent>
				</Collapsible>
				{workflowRunId && (
					<div className="[&_a]:min-h-11">
						<RunLinkChip runId={workflowRunId} />
					</div>
				)}
				{record.proofRef && (
					<Text className="wrap-anywhere">Proof: {record.proofRef.ref}</Text>
				)}
			</div>
		),
	};
}

export function knowledgeRow(entry: KnowledgeEntry): MemoryBrowserRow {
	return {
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
				<Text>
					Based on {entry.sourceCount}{" "}
					{entry.sourceCount === 1 ? "fact" : "facts"}
				</Text>
				{entry.revisionReasoning && <Text>{entry.revisionReasoning}</Text>}
				{(entry.sourceFactIds?.length || entry.supersedesId) && (
					<Collapsible>
						<CollapsibleDefaultTrigger className="min-h-11">
							Advanced
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							{entry.sourceFactIds?.length ? (
								<Text className="wrap-anywhere">
									Fact IDs: {entry.sourceFactIds.join(", ")}
								</Text>
							) : null}
							{entry.supersedesId && (
								<Text className="wrap-anywhere">
									Earlier version: {entry.supersedesId}
								</Text>
							)}
						</CollapsibleDefaultContent>
					</Collapsible>
				)}
			</div>
		),
	};
}

export function curiosityRow(item: CuriosityItem): MemoryBrowserRow {
	return {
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
					Topic: {item.domain} · Status: {CURIOSITY_STATUS_LABELS[item.status]}
				</Text>
				<Text>
					{item.factsLearned} facts learned · {item.gapsFound} open questions
					found
				</Text>
				<Text>Source: {CURIOSITY_SOURCE_LABELS[item.source]}</Text>
			</div>
		),
	};
}
