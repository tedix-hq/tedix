import { Button } from "./kumo/button";
import { formatCount } from "@/lib/format";

export function StatusFilters({
	label,
	total,
	groups,
	value,
	onChange,
}: {
	label: string;
	total: number;
	groups: ReadonlyMap<string, readonly unknown[]>;
	value: string;
	onChange: (status: string) => void;
}) {
	const options = [
		["All", total] as const,
		...Array.from(groups, ([status, rows]) => [status, rows.length] as const),
	];
	return (
		<div
			role="group"
			aria-label={label}
			className="flex min-w-0 flex-wrap gap-1"
		>
			{options.map(([status, count]) => (
				<Button
					key={status}
					size="sm"
					variant={value === status ? "secondary" : "ghost"}
					aria-pressed={value === status}
					onClick={() => onChange(status)}
				>
					{status}{" "}
					<span className="tabular-nums text-kumo-subtle">
						{formatCount(count)}
					</span>
				</Button>
			))}
		</div>
	);
}
