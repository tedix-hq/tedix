import { germanCopy } from "@/shared/os-copy-de";
import {
	useEffect,
	useState,
	type ComponentType,
	type ReactElement,
} from "react";
import { LoadError } from "@/components/kumo/alert";
import { ChoiceEffects } from "@/components/choice-effects";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { Text } from "@/components/kumo/text";
import { needsYouLabel } from "@/lib/use-needs-you";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { workHref, type NeedsYouType } from "@/lib/work-home-search";
import { formatCount } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { useHomeOutageCovers } from "@/lib/home-outage";
import { needsYouPriority, useNeedsYouList } from "./use-needs-you-list";
import { PendingRuleActions } from "./memory-rule-editor";

const needsYouHref = workHref({ tab: "needs-you" });

const actions: Record<NeedsYouType, { label: string; variant: BadgeVariant }> =
	{
		decisions: {
			get label() {
				return germanCopy("Decide", "Entscheiden");
			},
			variant: "warning",
		},
		approvals: {
			get label() {
				return germanCopy("Review request", "Anfrage prüfen");
			},
			variant: "warning",
		},
		questions: {
			get label() {
				return germanCopy("Answer", "Antworten");
			},
			variant: "warning",
		},
		proposed: {
			get label() {
				return germanCopy("Review", "Prüfen");
			},
			variant: "info",
		},
	};

type NeedsYouCardProps = {
	/** Lets a link on the page move to this card. */
	id?: string;
	limit: number;
	prioritize?: boolean;
	HandInCards?: ComponentType<{
		rows: NonNullable<ReturnType<typeof useNeedsYouList>["handInRows"]>;
	}>;
	inlineRuleApprovals?: boolean;
	beforeProposals?: ReactElement;
};

/** Home and Inbox show pending chat approvals alongside the Work queue. */
export function NeedsYouCard(props: NeedsYouCardProps) {
	const list = useNeedsYouList();
	return <NeedsYouCardContent {...props} list={list} />;
}

export function NeedsYouCardContent({
	list,
	id,
	limit,
	prioritize = false,
	HandInCards,
	inlineRuleApprovals = false,
	beforeProposals,
}: NeedsYouCardProps & { list: ReturnType<typeof useNeedsYouList> }) {
	const { ruleApprovals } = list;
	const rules = inlineRuleApprovals ? list.rules : [];
	const now = new Date(useNow(list.rows.length > 0, 60_000));
	const handIns = HandInCards ? list.handInRows : undefined;
	const listed = list.rows.filter(
		(row) =>
			!(HandInCards && row.handIn) &&
			!(inlineRuleApprovals && row.key.startsWith("rule:")),
	);
	// Proposals can wait, so they follow what the number counts.
	const requests = [
		...listed.filter((row) => row.type !== "proposed"),
		...listed.filter((row) => row.type === "proposed"),
	];
	// The queue is newest first. Stable sorting preserves recency within a rank.
	const ranked = (prioritize ? requests : requests.slice(0, limit)).map((row) =>
		needsYouPriority(row, now),
	);
	if (prioritize) ranked.sort((a, b) => a.rank - b.rank);
	const visible = ranked.slice(0, limit);
	const shown = visible.map(({ row, reason }) => {
		const sameTitle = visible.filter(
			(other) => other.row.key !== row.key && other.row.title === row.title,
		);
		const context = [];
		if (sameTitle.length) {
			const recordId = row.key.slice(row.key.indexOf(":") + 1);
			const run = row.skillRunId?.slice(0, 8);
			const distinctRun =
				run &&
				!sameTitle.some((other) => other.row.skillRunId?.startsWith(run));
			context.push(
				row.at && absoluteTime(row.at),
				row.detail,
				distinctRun
					? `Run ${run}`
					: `${row.type === "proposed" ? germanCopy("Work", "Aufgaben") : germanCopy("Request", "Anfrage")} ${recordId.slice(0, 8)}`,
			);
		} else if (/^(chat-approval|rule):/.test(row.key)) {
			// The title says what is asked, not which chat or person asks.
			context.push(row.detail);
		}
		const count = row.blockedWorkItems?.length ?? 0;
		const blocks = count
			? germanCopy(
					`Blocks ${formatCount(count)} ${count === 1 ? "task" : "tasks"}`,
					`Blockiert ${formatCount(count)} ${count === 1 ? "Aufgabe" : "Aufgaben"}`,
				)
			: null;
		return {
			...row,
			detail: [reason, blocks, ...context].filter(Boolean).join(" · "),
		};
	});
	const pending = !list.ready || list.settling;
	// Requests come from several reads. Drawing them one read at a time moved the
	// row under a person's pointer, so the first list waits for all of them.
	const [settled, setSettled] = useState(false);
	if (!settled && !pending) setSettled(true);
	useEffect(() => {
		// One slow read must not hide what the others found.
		const timeout = setTimeout(() => setSettled(true), 1_500);
		return () => clearTimeout(timeout);
	}, []);
	const failed = list.failed || list.partial;
	const covered = useHomeOutageCovers(list.error);
	const { total, more } = list;
	const firstProposed = shown.findIndex((row) => row.type === "proposed");
	// One kind of request needs no pill on every row; the heading says it.
	const mixed = new Set(shown.map((row) => row.type)).size > 1;
	const renderRows = (rows: typeof shown) => (
		<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
			{rows.map((row) => {
				const { label, variant } = actions[row.type];
				return (
					<li key={row.key} className="min-w-0">
						{!beforeProposals && row === shown[firstProposed] && (
							<Text
								as="h3"
								role="caption"
								tone="secondary"
								className="px-4 pt-2.5"
							>
								{germanCopy("Can wait ·", "Kann warten ·")}{" "}
								{formatCount(list.counts.proposed)} proposed
							</Text>
						)}
						<Link
							className="flex w-full min-w-0 items-center gap-3 rounded-none px-4 py-2.5"
							href={row.href}
							variant="collection"
						>
							<span className="grid min-w-0 flex-1 wrap-anywhere">
								<Text as="span" role="control">
									{sanitizeUntrustedText(row.title)}
								</Text>
								{row.type === "proposed" && row.proposalSummary && (
									<Text
										as="span"
										role="caption"
										tone="secondary"
										className={prioritize ? "max-sm:line-clamp-2" : undefined}
									>
										{row.proposalSummary}
									</Text>
								)}
								{row.detail && (
									<Text as="span" role="caption" tone="secondary">
										{sanitizeUntrustedText(row.detail)}
									</Text>
								)}
							</span>
							{(mixed || row.type === "approvals") && (
								<Badge className="shrink-0" variant={variant}>
									{label}
								</Badge>
							)}
						</Link>
					</li>
				);
			})}
		</ul>
	);
	const split = beforeProposals && firstProposed !== -1;
	const requestRows = split ? shown.slice(0, firstProposed) : shown;
	const proposalLink = shown.length === 0 &&
		list.counts.proposed > 0 &&
		!total && (
			<Text as="p" className="px-4 py-3" tone="secondary">
				{germanCopy(
					"Open Work to review the waiting proposals.",
					"Öffne Aufgaben, um die offenen Vorschläge zu prüfen.",
				)}
			</Text>
		);
	const loading = !settled && !failed;
	const needsYou = (
		<LayerCard
			data-needs-you=""
			id={id}
			tabIndex={id ? -1 : undefined}
			className={id ? "scroll-mt-4 outline-none" : undefined}
		>
			<LayerCardSecondary className="flex min-w-0 flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<Text as="h2" role="label" weight="semibold" tone="strong">
						{germanCopy("Needs you", "Wartet auf dich")}
					</Text>
					{total > 0 && (
						<Badge variant="warning" className="tabular-nums">
							{needsYouLabel(total, more || failed || pending)}
						</Badge>
					)}
					{pending && !failed && (shown.length > 0 || rules.length > 0) && (
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="truncate max-sm:sr-only"
							aria-live="polite"
						>
							{germanCopy(
								"Checking for requests…",
								"Anfragen werden gesucht …",
							)}
						</Text>
					)}
				</div>
				<Link href={needsYouHref} variant="navigation">
					{germanCopy("Open in Work", "In Aufgaben öffnen")}
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{failed && !covered && (
					<LoadError
						title={germanCopy(
							"Some requests could not be loaded",
							"Einige Anfragen konnten nicht geladen werden",
						)}
						error={list.error}
						onRetry={list.retry}
					/>
				)}
				{list.chatsPartial && (
					<Text as="p" className="px-4 py-3" tone="secondary">
						{germanCopy(
							"Some chat approvals may be missing.",
							"Einige Freigabeanfragen aus Chats fehlen möglicherweise.",
						)}
					</Text>
				)}
				{rules.length > 0 && (
					<ul
						aria-label={germanCopy(
							"Team rules waiting for approval",
							"Teamregeln, die auf Freigabe warten",
						)}
						className="m-0 grid list-none divide-y divide-kumo-hairline p-0"
					>
						{rules.map((rule) => (
							<li key={rule.id} className="grid gap-2 px-4 py-3">
								<Text
									as="h3"
									role="control"
									className="whitespace-pre-wrap wrap-anywhere"
								>
									{germanCopy("Rule waiting:", "Regel zur Freigabe:")}{" "}
									{sanitizeUntrustedText(rule.text)}
								</Text>
								<Text role="caption" tone="secondary">
									{rule.authorName
										? `Written by ${sanitizeUntrustedText(rule.authorName)}`
										: germanCopy(
												"Author name unavailable",
												"Name nicht verfügbar",
											)}
								</Text>
								<ChoiceEffects
									choices={[
										{
											label: germanCopy("Approve", "Genehmigen"),
											effect: germanCopy(
												"Every tedi in your organization follows this rule.",
												"Alle Tedis deiner Organisation befolgen diese Regel.",
											),
										},
										{
											label: germanCopy("Decline", "Ablehnen"),
											effect: germanCopy(
												"The rule does not take effect.",
												"Die Regel tritt nicht in Kraft.",
											),
										},
									]}
									advice=""
								/>
								<PendingRuleActions key={rule.revision} rule={rule} />
							</li>
						))}
					</ul>
				)}
				{inlineRuleApprovals && ruleApprovals.hasNextPage && (
					<div className="px-4 py-2">
						<Button
							variant="secondary"
							disabled={ruleApprovals.isFetching}
							onClick={() => void ruleApprovals.fetchNextPage()}
						>
							{germanCopy("Show more rules", "Weitere Regeln anzeigen")}
						</Button>
					</div>
				)}
				{loading ? (
					<div
						aria-busy="true"
						aria-label={germanCopy(
							"Loading requests",
							"Anfragen werden geladen",
						)}
						className="px-4 py-1"
					>
						<ListSkeleton rows={limit} rowClassName="h-9" />
					</div>
				) : requestRows.length > 0 ? (
					renderRows(requestRows)
				) : !beforeProposals && proposalLink ? (
					proposalLink
				) : handIns?.length || rules.length ? null : !failed && !more ? (
					<Empty
						appearance="inline"
						className="px-4! py-4!"
						title={germanCopy("Nothing needs you", "Nichts wartet auf dich")}
					/>
				) : null}
				{HandInCards && handIns?.length ? (
					<div className="p-4">
						<HandInCards rows={handIns} />
					</div>
				) : null}
			</LayerCardPrimary>
		</LayerCard>
	);
	return (
		<>
			{needsYou}
			{beforeProposals}
			{beforeProposals && !loading && (split || proposalLink) && (
				<LayerCard>
					<LayerCardSecondary>
						<Text as="h2" role="label" weight="semibold" tone="strong">
							{germanCopy("Can wait ·", "Kann warten ·")}{" "}
							{formatCount(list.counts.proposed)} proposed
						</Text>
					</LayerCardSecondary>
					<LayerCardPrimary className="p-0">
						{split ? renderRows(shown.slice(firstProposed)) : proposalLink}
					</LayerCardPrimary>
				</LayerCard>
			)}
		</>
	);
}
