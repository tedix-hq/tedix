import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { Link } from "@/components/kumo/link";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";

export function Picker({
	value,
	onChange,
	name,
	options,
}: {
	value: string;
	onChange: (value: string) => void;
	name: string;
	options: { value: string; label: string }[];
}) {
	return (
		<Select
			value={value}
			onValueChange={(next) => {
				if (next !== null) onChange(next);
			}}
		>
			<SelectTrigger
				aria-label={name}
				size="sm"
				className="w-auto min-w-32 max-w-64"
			>
				<SelectValue>
					{options.find((option) => option.value === value)?.label}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{options.map((option) => (
					<SelectItem key={option.value} value={option.value}>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export function ItemLink({ item }: { item: WorkItem }) {
	return (
		<Link
			href={`/work/items/${item.id}`}
			variant="record"
			className="min-w-0 font-medium [overflow-wrap:anywhere]"
		>
			{item.title}
		</Link>
	);
}
