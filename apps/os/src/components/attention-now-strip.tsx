import {
	ATTENTION_COPY,
	attentionCopy,
	attentionSourceLabel,
} from "@tedix/api-contract/utils/attention-copy";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	ATTENTION_SOURCES,
	attentionSource,
	attentionStatus,
	attentionTimestamp,
	duration,
	type AttentionCard,
} from "@/lib/attention";

export function AttentionNowStrip({
	cards,
	now,
}: {
	cards: AttentionCard[];
	now: number;
}) {
	const start = now - 7_200_000;
	const lanes = cards.filter(
		(c) =>
			c.source !== "backlog" &&
			attentionTimestamp(c.startedAt) <= now &&
			attentionTimestamp(c.finishedAt || c.heartbeatAt || "") >= start,
	);
	const visible = lanes.slice(0, 20);
	return (
		<Card>
			<CardHeader>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<CardTitle>{ATTENTION_COPY.now}</CardTitle>
					<Text role="label" tone="secondary">
						{attentionCopy("recentLanes", { count: lanes.length })}
					</Text>
				</div>
			</CardHeader>
			<CardContent>
				<div
					className="attention-timeline flex h-12 items-end gap-1 sm:hidden"
					aria-label={ATTENTION_COPY.sparkline}
				>
					{Array.from({ length: 24 }, (_, i) => {
						const at = start + i * 300_000;
						const count = lanes.filter(
							(c) =>
								attentionTimestamp(c.startedAt) <= at &&
								attentionTimestamp(c.finishedAt || c.heartbeatAt || "") >= at,
						).length;
						return (
							<span
								key={i}
								className="flex-1 rounded-t bg-kumo-brand"
								style={{
									height: `${Math.max(4, (count / Math.max(1, lanes.length)) * 100)}%`,
								}}
							/>
						);
					})}
				</div>
				<ul
					className="mt-3 max-h-48 space-y-2 overflow-y-auto sm:hidden"
					data-attention-phone-lanes
					aria-label={attentionCopy("recentLanes", { count: lanes.length })}
				>
					{visible.map((c) => {
						const source = attentionSource(c);
						const sourceLabel = attentionSourceLabel(
							source,
							source === "factory" ? c.factoryName : c.tediName,
						);
						const end = Math.min(
							now,
							attentionTimestamp(c.finishedAt || c.heartbeatAt || ""),
						);
						return (
							<li
								key={`${c.source}:${c.id}`}
								className="border-kumo-line flex min-w-0 items-start gap-2 border-b pb-2 last:border-b-0 last:pb-0"
							>
								<span
									className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
									style={{ background: ATTENTION_SOURCES[source].color }}
									aria-hidden="true"
								/>
								<div className="min-w-0 flex-1">
									<Link href={c.href} className="break-words">
										<Text as="span" role="label" className="text-inherit">
											{sourceLabel} · {c.title}
										</Text>
									</Link>
									<Text role="label" tone="secondary">
										{duration(end - attentionTimestamp(c.startedAt))} ·{" "}
										{attentionStatus(c, now)}
									</Text>
								</div>
							</li>
						);
					})}
				</ul>
				<div className="hidden max-h-64 space-y-2 overflow-y-auto sm:block">
					{visible.map((c) => {
						const source = attentionSource(c);
						const sourceLabel = attentionSourceLabel(
							source,
							source === "factory" ? c.factoryName : c.tediName,
						);
						const left = Math.max(
							0,
							((attentionTimestamp(c.startedAt) - start) / 7_200_000) * 100,
						);
						const end = Math.min(
							now,
							attentionTimestamp(c.finishedAt || c.heartbeatAt || ""),
						);
						const width = Math.max(
							0.5,
							((end - Math.max(start, attentionTimestamp(c.startedAt))) /
								7_200_000) *
								100,
						);
						return (
							<div
								key={`${c.source}:${c.id}`}
								className="grid grid-cols-[minmax(0,12rem)_1fr] items-center gap-3"
							>
								<Link
									href={c.href}
									className="truncate"
									title={`${sourceLabel} · ${c.title}`}
								>
									<Text as="span" role="label" className="text-inherit">
										{sourceLabel} · {c.title}
									</Text>
								</Link>
								<div className="attention-timeline relative h-5 rounded bg-kumo-control">
									<div
										className="absolute inset-y-1 rounded transition-[left,width] duration-tedix-structural ease-tedix-standard motion-reduce:transition-none"
										style={{
											left: `${left}%`,
											width: `${width}%`,
											background: ATTENTION_SOURCES[attentionSource(c)].color,
										}}
										title={`${c.title} · ${attentionStatus(c, now)}`}
									/>
								</div>
							</div>
						);
					})}
				</div>
				{lanes.length > visible.length && (
					<Text as="p" role="label" tone="secondary">
						Showing {visible.length} of {lanes.length} runners. The chart
						includes all of them.
					</Text>
				)}
				{!lanes.length && (
					<Text tone="secondary">{ATTENTION_COPY.noRecentActivity}</Text>
				)}
				<Text
					as="p"
					role="label"
					tone="secondary"
					className="mt-2 flex justify-between"
				>
					<span>{ATTENTION_COPY.twoHoursAgo}</span>
					<span>{ATTENTION_COPY.oneHourAgo}</span>
					<span>{ATTENTION_COPY.now}</span>
				</Text>
				<Text role="label" tone="secondary">
					{ATTENTION_COPY.timelineHelp}
				</Text>
			</CardContent>
		</Card>
	);
}
