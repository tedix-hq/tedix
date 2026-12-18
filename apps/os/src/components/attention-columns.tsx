import {
	ATTENTION_COPY,
	attentionSourceLabel,
	lastStepLabel,
	RUNNING_QUIET_AFTER_MS,
} from "@tedix/api-contract/utils/attention-copy";
import type { AttentionLayout } from "@tedix/api-contract/schemas/attention-layout";
import { Badge } from "@/components/kumo/badge";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { cn } from "@/lib/utils";
import {
	ATTENTION_SOURCES,
	attentionSource,
	attentionStatus,
	attentionTimestamp,
	duration,
	heartbeatAge,
	type AttentionCard,
} from "@/lib/attention";
import { AttentionSourceIcon } from "./attention-source-icon";

export const ATTENTION_COLUMNS = [
	["waiting", ATTENTION_COPY.waiting],
	["blocked", ATTENTION_COPY.blockedOrInactive],
	["moving", ATTENTION_COPY.running],
	["backlog", ATTENTION_COPY.backlog],
	["done", ATTENTION_COPY.doneToday],
] as const;

function LiveCard({
	card,
	now,
	project,
	compact,
}: {
	card: AttentionCard;
	now: number;
	project?: string;
	compact: boolean;
}) {
	const source = attentionSource(card);
	const age = heartbeatAge(card, now);
	const live = card.column !== "done" && card.column !== "backlog";
	const tracked = live && card.source !== "interaction";
	const stale = tracked && (age === null || age >= 300_000);
	const end =
		attentionTimestamp(card.finishedAt || "") ||
		(live || card.column === "backlog"
			? now
			: attentionTimestamp(card.heartbeatAt || ""));
	return (
		<Card
			className={cn(
				"attention-card min-w-0",
				card.column === "waiting" && "border-kumo-warning",
			)}
			data-stale={stale || undefined}
			data-column={card.column}
			size={compact ? "sm" : "default"}
		>
			<CardHeader>
				<div className="flex items-center gap-2">
					<AttentionSourceIcon source={source} />
					<Text role="label" tone="secondary" className="min-w-0 break-words">
						{card.column === "backlog"
							? ATTENTION_COPY.ready
							: attentionSourceLabel(
									source,
									source === "factory" ? card.factoryName : card.tediName,
								)}
					</Text>
					{tracked && (
						<span
							aria-label={
								age === null
									? ATTENTION_COPY.heartbeatUnknown
									: stale
										? ATTENTION_COPY.heartbeatStale
										: ATTENTION_COPY.heartbeatReceived
							}
							className={`ml-auto h-2 w-2 shrink-0 rounded-full ${!stale ? "attention-heartbeat" : ""}`}
							style={{
								background: ATTENTION_SOURCES[source].color,
								opacity:
									age === null ? 0.15 : Math.max(0.15, 1 - age / 300_000),
							}}
						/>
					)}
				</div>
				<CardTitle className={cn("break-words", stale && "text-kumo-subtle")}>
					<Link href={card.href} variant={stale ? "current" : "inline"}>
						{card.title}
					</Link>
				</CardTitle>
			</CardHeader>
			<CardContent className="flex flex-col gap-2 break-words">
				{project && (
					<Text role="label" tone="secondary">
						{project}
					</Text>
				)}
				<Text role="label">
					<time dateTime={card.startedAt}>
						{duration(end - attentionTimestamp(card.startedAt))}
					</time>{" "}
					· {attentionStatus(card, now)}
				</Text>
				{card.column === "moving" && card.source !== "interaction" && (
					<div className="flex flex-wrap items-center gap-2">
						<Text role="label" tone="secondary">
							{age === null
								? ATTENTION_COPY.heartbeatUnknown
								: lastStepLabel(age)}
						</Text>
						{(age === null || age > RUNNING_QUIET_AFTER_MS) && (
							<Badge variant="warning">{ATTENTION_COPY.quiet}</Badge>
						)}
					</div>
				)}
				<Text key={card.note} className="attention-note" tone="secondary">
					{card.note}
				</Text>
			</CardContent>
		</Card>
	);
}

export function AttentionColumns({
	cards,
	now,
	projectNames,
	hiddenColumns,
	compact,
}: {
	cards: AttentionCard[];
	now: number;
	projectNames: ReadonlyMap<string, string>;
	hiddenColumns: AttentionLayout["hiddenColumns"];
	compact: boolean;
}) {
	return (
		<div className="space-y-6">
			{ATTENTION_COLUMNS.filter(([key]) => !hiddenColumns.includes(key)).map(
				([key, title]) => {
					const group = cards.filter((c) => c.column === key);
					return (
						<section key={key} aria-label={title} className="space-y-3">
							<div className="flex items-center gap-2">
								<Text as="h2" role="section">
									{title}
								</Text>
								<Badge variant={key === "waiting" ? "warning" : "secondary"}>
									{group.length}
								</Badge>
							</div>
							<div
								className={`grid min-w-0 gap-3 ${key === "waiting" ? "lg:grid-cols-2" : "md:grid-cols-2 xl:grid-cols-3"}`}
							>
								{group.map((card) => (
									<LiveCard
										key={`${card.source}:${card.id}`}
										card={card}
										now={now}
										project={projectNames.get(card.projectId ?? "")}
										compact={compact}
									/>
								))}
							</div>
							{!group.length && (
								<Empty appearance="inline">
									{key === "waiting"
										? ATTENTION_COPY.noReplyNeeded
										: ATTENTION_COPY.nothingHere}
								</Empty>
							)}
						</section>
					);
				},
			)}
			{!cards.length && (
				<Empty appearance="inline">{ATTENTION_COPY.noFocusMatches}</Empty>
			)}
		</div>
	);
}
