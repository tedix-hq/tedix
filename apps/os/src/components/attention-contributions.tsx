import { ATTENTION_COPY } from "@tedix/api-contract/utils/attention-copy";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import {
	ATTENTION_SOURCES,
	activityDuration,
	attentionSource,
	type AttentionCard,
} from "@/lib/attention";
import { formatPercent } from "@/lib/format";
import { AttentionSourceIcon } from "./attention-source-icon";

type Source = keyof typeof ATTENTION_SOURCES;

export function AttentionContributions({
	cards,
	now,
	sourceFilters,
	onSourceFiltersChange,
	saving,
	contributor,
	onContributorChange,
}: {
	cards: AttentionCard[];
	now: number;
	sourceFilters: Source[];
	onSourceFiltersChange?: (filters: Source[]) => void;
	saving: boolean;
	contributor: string | null;
	onContributorChange: (contributor: string | null) => void;
}) {
	const total = cards.reduce((sum, c) => sum + activityDuration(c, now), 0);
	const activityShares = Object.entries(ATTENTION_SOURCES).map(
		([key, source]) => {
			const id = key as keyof typeof ATTENTION_SOURCES;
			const time = cards
				.filter((c) => attentionSource(c) === id)
				.reduce((sum, c) => sum + activityDuration(c, now), 0);
			const share = total ? time / total : 0;
			return { id, source, share, percentage: formatPercent(share) };
		},
	);
	const activityLabel = activityShares
		.map(({ source, percentage }) => `${source.label}: ${percentage}`)
		.join(", ");
	return (
		<Card>
			<CardHeader>
				<CardTitle>{ATTENTION_COPY.contributions}</CardTitle>
				<Text role="label" tone="secondary">
					{ATTENTION_COPY.contributionHelp}
				</Text>
			</CardHeader>
			<CardContent className="space-y-3">
				<div
					className="flex h-2 overflow-hidden rounded-full bg-kumo-control"
					role="img"
					aria-label={`${ATTENTION_COPY.activityBySource}: ${activityLabel}`}
				>
					{activityShares.map(({ id, source, share }) => (
						<span
							key={id}
							style={{
								background: source.color,
								width: `${share * 100}%`,
							}}
						/>
					))}
				</div>
				<div className="flex flex-wrap gap-2">
					{activityShares
						.filter(
							({ id }) =>
								id !== "unknown" ||
								cards.some(
									(c) => attentionSource(c) === id && c.source !== "backlog",
								),
						)
						.map(({ id, source, percentage }) => (
							<Switch
								key={id}
								size="sm"
								disabled={!onSourceFiltersChange || saving}
								checked={sourceFilters.includes(id)}
								onCheckedChange={(checked) =>
									onSourceFiltersChange?.(
										checked
											? [...sourceFilters, id]
											: sourceFilters.filter((s) => s !== id),
									)
								}
								label={
									<span className="inline-flex items-center gap-1">
										<AttentionSourceIcon source={id} />
										{source.label} · {percentage}
									</span>
								}
							/>
						))}
				</div>
				<SegmentedControl
					ariaLabel="Filter by contributor"
					compact
					value={contributor ?? ""}
					onValueChange={(value) => onContributorChange(value || null)}
					options={[
						{ value: "", label: "All" },
						...[
							...new Set(
								cards
									.flatMap((c) => [c.tediName, c.factoryName])
									.filter((n): n is string => !!n),
							),
						].map((name) => ({
							value: name,
							label: (
								<>
									{name} ·{" "}
									{
										cards.filter(
											(c) => c.tediName === name || c.factoryName === name,
										).length
									}
								</>
							),
						})),
					]}
				/>
			</CardContent>
		</Card>
	);
}
