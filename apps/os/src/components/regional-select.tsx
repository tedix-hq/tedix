import { germanCopy } from "@/shared/os-copy-de";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";

const FOLLOW_SYSTEM = "__system__";

export function RegionalSelect({
	label,
	defaultLabel = germanCopy("Follow browser", "Wie im Browser"),
	value,
	options,
	onValueChange,
}: {
	label: string;
	defaultLabel?: string;
	value: string | null;
	options: readonly { value: string; label: string }[];
	onValueChange: (value: string | null) => void;
}) {
	return (
		<Select
			value={value ?? FOLLOW_SYSTEM}
			onValueChange={(next) =>
				onValueChange(next === FOLLOW_SYSTEM ? null : String(next))
			}
		>
			<SelectTrigger
				aria-label={label}
				className="min-h-7 w-full max-w-full py-1 data-[size=sm]:h-auto sm:w-60"
				size="sm"
			>
				<SelectValue className="whitespace-normal text-clip [overflow-wrap:anywhere]">
					{(next) =>
						next === FOLLOW_SYSTEM
							? defaultLabel
							: (options.find((option) => option.value === next)?.label ??
								String(next))
					}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				<SelectItem value={FOLLOW_SYSTEM}>{defaultLabel}</SelectItem>
				{options.map((option) => (
					<SelectItem key={option.value} value={option.value}>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
