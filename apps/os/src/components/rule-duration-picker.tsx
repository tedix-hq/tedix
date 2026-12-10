import { SegmentedControl } from "@/components/kumo/segmented-control";

export type RuleDuration = 1 | 7 | 30 | null;

const DURATION_OPTIONS = [
	{ value: "1", label: "1 day" },
	{ value: "7", label: "7 days" },
	{ value: "30", label: "30 days" },
	{ value: "none", label: "No end" },
] as const;

/** How long a saved approval lasts: 1, 7 or 30 days, or no end date. */
export function RuleDurationPicker({
	value,
	onChange,
	disabled,
}: {
	value: RuleDuration;
	onChange: (value: RuleDuration) => void;
	disabled?: boolean;
}) {
	return (
		<SegmentedControl
			ariaLabel="How long it lasts"
			compact
			disabled={disabled}
			value={value === null ? "none" : String(value)}
			onValueChange={(next) =>
				onChange(next === "none" ? null : (Number(next) as 1 | 7 | 30))
			}
			options={DURATION_OPTIONS}
		/>
	);
}
