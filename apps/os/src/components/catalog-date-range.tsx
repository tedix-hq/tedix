import { CalendarBlankIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { formatCategoryLabel, ISO_DAY } from "@/components/catalog-chart";
import { Button } from "@/components/kumo/button";
import { DatePicker } from "@/components/kumo/date-picker";
import {
	Popover,
	PopoverContent,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";

export type CatalogDateFilterState = {
	preset?: string;
	from?: string;
	to?: string;
};
/** The range Kumo's DatePicker selects in `range` mode. */
type DayRange = { from: Date | undefined; to?: Date | undefined };

function isoDayToDate(day: string | undefined): Date | undefined {
	return day && ISO_DAY.test(day) ? new Date(`${day}T00:00:00Z`) : undefined;
}

function dateToIsoDay(date: Date | undefined): string | undefined {
	return date ? date.toISOString().slice(0, 10) : undefined;
}

function customRangeLabel(from?: string, to?: string): string | null {
	if (from && to)
		return from === to
			? formatCategoryLabel(from)
			: `${formatCategoryLabel(from)} – ${formatCategoryLabel(to)}`;
	if (from) return `From ${formatCategoryLabel(from)}`;
	if (to) return `Until ${formatCategoryLabel(to)}`;
	return null;
}

/** Preset pills plus a Kumo popover for a custom From–To range. */
export function CatalogDateRangeFilter({
	label,
	presets,
	value,
	allowCustomRange,
	container,
	onChange,
}: {
	label: string;
	presets: ReadonlyArray<{ value: string; label: string }>;
	value: CatalogDateFilterState;
	allowCustomRange?: boolean;
	container?: HTMLElement | null;
	onChange: (next: CatalogDateFilterState) => void;
}) {
	useOsFormattingPreferences();
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState<DayRange | undefined>();
	const isRange = value.preset === "range";
	const activeRange = isRange ? customRangeLabel(value.from, value.to) : null;
	const draftLabel = customRangeLabel(
		dateToIsoDay(draft?.from),
		dateToIsoDay(draft?.to),
	);
	return (
		<div
			role="group"
			aria-label={label}
			className="flex flex-wrap items-center gap-2"
		>
			<SegmentedControl
				ariaLabel={label}
				value={isRange ? "" : (value.preset ?? presets[0]!.value)}
				options={presets.map((p) => ({ value: p.value, label: p.label }))}
				onValueChange={(preset) => onChange({ ...value, preset })}
			/>
			{allowCustomRange ? (
				<Popover
					open={open}
					onOpenChange={(next) => {
						if (next)
							setDraft({
								from: isoDayToDate(value.from),
								to: isoDayToDate(value.to),
							});
						setOpen(next);
					}}
				>
					<PopoverTrigger
						render={
							<Button
								variant={isRange ? "secondary" : "outline"}
								size="sm"
								aria-label={
									activeRange ? `Custom range, ${activeRange}` : "Custom range"
								}
								data-active={isRange || undefined}
							/>
						}
					>
						<CalendarBlankIcon aria-hidden size={14} />
						<span className="tabular-nums">
							{activeRange ?? "Custom range"}
						</span>
					</PopoverTrigger>
					<PopoverContent
						align="end"
						className="w-auto p-0"
						container={container}
					>
						<PopoverTitle className="sr-only">Custom range</PopoverTitle>
						<DatePicker
							mode="range"
							timeZone="UTC"
							selected={draft}
							defaultMonth={draft?.from ?? draft?.to}
							onChange={(range) => setDraft(range)}
						/>
						<div className="flex items-center justify-between gap-3 border-t border-kumo-hairline p-2">
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="tabular-nums"
							>
								{draftLabel ?? "Pick a start and end day"}
							</Text>
							<div className="flex items-center gap-1.5">
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										onChange({ preset: presets[0]!.value });
										setOpen(false);
									}}
								>
									Clear
								</Button>
								<Button
									size="sm"
									disabled={!draft?.from}
									onClick={() => {
										const from = dateToIsoDay(draft?.from);
										onChange({
											preset: "range",
											from,
											to: dateToIsoDay(draft?.to) ?? from,
										});
										setOpen(false);
									}}
								>
									Apply
								</Button>
							</div>
						</div>
					</PopoverContent>
				</Popover>
			) : null}
		</div>
	);
}
