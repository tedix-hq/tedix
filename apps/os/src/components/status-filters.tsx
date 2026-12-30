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
	return (
		<FilterButtons
			label={label}
			value={value}
			onChange={onChange}
			options={[
				{ value: "All", label: "All", count: total },
				...Array.from(groups, ([status, rows]) => ({
					value: status,
					label: status,
					count: rows.length,
				})),
			]}
		/>
	);
}

export function FilterButtons<T extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: readonly { value: T; label: string; count?: number }[];
	onChange: (next: T) => void;
}) {
	return (
		<div
			role="group"
			aria-label={label}
			className="flex min-w-0 flex-wrap gap-1"
		>
			{options.map(({ value: status, label: caption, count }) => (
				<Button
					key={status}
					size="sm"
					variant={value === status ? "secondary" : "ghost"}
					aria-pressed={value === status}
					onClick={() => onChange(status)}
				>
					{caption}
					{count != null && (
						<span className="tabular-nums text-kumo-subtle">
							{formatCount(count)}
						</span>
					)}
				</Button>
			))}
		</div>
	);
}
