import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { skillPortfolioBalanceQueryOptions } from "@/lib/query-options/skills";

/** A share counts as within the envelope when it is this close to its target. */
const TOLERANCE = 0.1;

const LAYERS = [
	{ key: "record", label: "Stable", color: "bg-kumo-brand" },
	{ key: "differentiation", label: "Adapting", color: "bg-kumo-info" },
	{ key: "innovation", label: "Experimental", color: "bg-kumo-warning" },
] as const;

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** Read-only bar: how skills split across stable, adapting and experimental. */
export function SkillPortfolioBalance() {
	const balance = useQuery(skillPortfolioBalanceQueryOptions());
	const data = balance.data;
	if (balance.isPending) {
		return (
			<section
				aria-label="Skill balance"
				aria-busy="true"
				className="mb-4 flex flex-col gap-2"
			>
				<Text as="h2" role="label">
					Skill balance
				</Text>
				<div role="status" aria-label="Loading skill balance">
					<Skeleton className="h-2 w-full rounded-full" />
				</div>
			</section>
		);
	}
	if (!data) {
		return (
			<section aria-label="Skill balance" className="mb-4">
				<LoadError
					data-list-state="error"
					title="Skill balance could not be loaded"
					error={balance.error}
					onRetry={balance.refetch}
					retrying={balance.isFetching}
				/>
			</section>
		);
	}
	if (data.totalSkills === 0) return null;

	const within =
		!data.stagnation &&
		LAYERS.every(
			({ key }) => Math.abs(data.layers[key].deviation) <= TOLERANCE,
		);
	const summary = LAYERS.map(
		({ key, label }) => `${label} ${percent(data.layers[key].share)}`,
	).join(", ");

	return (
		<section aria-label="Skill balance" className="mb-4 flex flex-col gap-2">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<Text as="h2" role="label">
					Skill balance
				</Text>
				<Text as="span" role="caption" tone="secondary">
					{within
						? "Within the healthy envelope"
						: data.stagnation
							? "Outside the healthy envelope: all skills sit in one layer"
							: "Outside the healthy envelope"}
					{" · target "}
					{LAYERS.map(
						({ key, label }) =>
							`${label} ${percent(data.healthyEnvelope[key])}`,
					).join(" / ")}
				</Text>
			</div>
			<div
				role="img"
				aria-label={`${summary}. ${within ? "Within" : "Outside"} the healthy envelope.`}
				className="flex h-2 w-full overflow-hidden rounded-full bg-kumo-fill"
			>
				{LAYERS.map(({ key, color }) => (
					<div
						key={key}
						className={color}
						style={{ width: `${data.layers[key].share * 100}%` }}
					/>
				))}
			</div>
			<div className="flex flex-wrap gap-x-4 gap-y-1">
				{LAYERS.map(({ key, label, color }) => (
					<Text key={key} as="span" role="caption" tone="secondary">
						<span
							className={`mr-1 inline-block size-2 rounded-full ${color}`}
							aria-hidden
						/>
						{label} {percent(data.layers[key].share)} ({data.layers[key].count})
					</Text>
				))}
			</div>
		</section>
	);
}
