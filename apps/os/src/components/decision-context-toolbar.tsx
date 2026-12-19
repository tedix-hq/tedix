import { CaretUpDownIcon, SlidersHorizontalIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Combobox } from "@/components/kumo/combobox";
import {
	PopoverRoot,
	PopoverTrigger,
	PopoverContent,
} from "@/components/kumo/popover";
import {
	Select,
	SelectTrigger,
	SelectContent,
	SelectItem,
} from "@/components/kumo/select";
import { Toolbar } from "@/components/kumo/toolbar";
import { useDecisionRailPhone } from "./decision-rail-context";

export function DecisionContextToolbar({
	children,
	filters,
	activeFilterCount = 0,
}: {
	children?: ReactNode;
	filters?: ReactNode;
	activeFilterCount?: number;
}) {
	const phone = useDecisionRailPhone();
	if (!children && !filters) return null;
	const activeCount = activeFilterCount > 0 ? activeFilterCount : 0;
	return (
		<div className="feed-deck fd-app-toolbar">
			{children}
			{filters &&
				(phone ? (
					<PopoverRoot>
						<PopoverTrigger
							render={
								activeCount > 0 ? (
									<Button
										variant="ghost"
										size="sm"
										aria-label={`Filters (${activeCount} active)`}
										className="min-h-11 gap-1.5 px-2.5"
									/>
								) : (
									<Button variant="ghost" size="icon" aria-label="Filters" />
								)
							}
						>
							<SlidersHorizontalIcon size={20} aria-hidden="true" />
							{activeCount > 0 ? (
								<Badge
									variant="primary"
									aria-hidden="true"
									data-active-filter-count={activeCount}
									className="min-w-5 justify-center px-1.5 tabular-nums"
								>
									{activeCount}
								</Badge>
							) : null}
						</PopoverTrigger>
						<PopoverContent align="end" className="fd-mobile-filters p-1">
							{filters}
						</PopoverContent>
					</PopoverRoot>
				) : (
					<div className="fd-toolbar-filters">{filters}</div>
				))}
		</div>
	);
}

export function DecisionFilterChip({
	label,
	ariaLabel,
	value,
	onValueChange,
	options,
	searchable = false,
	inToolbar = false,
}: {
	label: ReactNode;
	ariaLabel: string;
	value: string;
	onValueChange: (value: string) => void;
	options: { value: string; label: string | undefined }[];
	searchable?: boolean;
	inToolbar?: boolean;
}) {
	if (searchable && options.length > 8) {
		return (
			<Combobox
				items={options}
				value={options.find((option) => option.value === value)}
				isItemEqualToValue={(a, b) => a.value === b.value}
				onValueChange={(option) => {
					if (option) onValueChange(option.value);
				}}
			>
				<Combobox.Trigger
					render={
						inToolbar ? (
							<Toolbar.Button className="fd-filter-chip justify-between gap-1.5 px-2.5 font-normal" />
						) : (
							<Button variant="ghost" size="sm" className="fd-filter-chip" />
						)
					}
					aria-label={ariaLabel}
				>
					{label}
					<Combobox.Icon className="flex shrink-0 items-center text-kumo-subtle">
						<CaretUpDownIcon aria-hidden className="size-4 fill-current" />
					</Combobox.Icon>
				</Combobox.Trigger>
				<Combobox.Content className="fd-filter-options w-56 max-w-[calc(100vw-2rem)] p-1 z-(--tedix-layer-dropdown)">
					<Combobox.Input
						aria-label="Find a project"
						placeholder="Find a project…"
						className="mt-0 px-2 first:mb-1"
					/>
					<Combobox.Empty>No projects found</Combobox.Empty>
					<Combobox.List>
						{(option: (typeof options)[number]) => (
							<Combobox.Item
								key={option.value}
								value={option}
								className="mx-0 min-h-8 items-center px-2 py-1 type-tedix-control max-sm:min-h-11 coarse:min-h-11"
							>
								{option.label}
							</Combobox.Item>
						)}
					</Combobox.List>
				</Combobox.Content>
			</Combobox>
		);
	}
	return (
		<Select
			value={value}
			inputRef={(input) => input?.setAttribute("aria-label", ariaLabel)}
			onValueChange={(next) => {
				if (next !== null) onValueChange(next);
			}}
			items={options}
		>
			<SelectTrigger
				variant={inToolbar ? "toolbar" : "default"}
				size="sm"
				aria-label={ariaLabel}
				className={
					inToolbar
						? "fd-filter-chip"
						: "fd-filter-chip border-0 bg-transparent ring-0"
				}
			>
				{label}
			</SelectTrigger>
			<SelectContent
				align="start"
				alignItemWithTrigger={false}
				aria-label={ariaLabel}
				className="fd-filter-options w-56 max-w-[calc(100vw-2rem)] p-1"
			>
				{options.map((option) => (
					<SelectItem
						key={option.value}
						value={option.value}
						className="mx-0 min-h-8 px-2 py-1"
					>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
