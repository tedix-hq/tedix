import { Combobox } from "@/components/kumo/combobox";
import { Button } from "@/components/kumo/button";
import { ListSkeleton } from "@/components/list-skeleton";

export type PickerStatus = "ready" | "loading" | "error";

export function OperationPicker({
	label,
	options,
	status = "ready",
	onRetry,
	value,
	onSelect,
	onSearch,
	selectedLabel,
}: {
	label: string;
	options: { value: string; label: string }[];
	/** Say so when the list is still loading or its read failed. */
	status?: PickerStatus;
	onRetry?: () => void;
	value: string;
	onSelect: (id: string) => void;
	/** Server-side search: the caller refetches `options` for the typed text. */
	onSearch?: (text: string) => void;
	/** Label of the chosen value when it is not among the current `options`. */
	selectedLabel?: string;
}) {
	const selected =
		options.find((option) => option.value === value) ??
		(value && selectedLabel ? { value, label: selectedLabel } : undefined);
	return (
		<Combobox
			items={options}
			value={selected ?? null}
			isItemEqualToValue={(a, b) => a.value === b.value}
			onValueChange={(option) => {
				if (option) onSelect(option.value);
			}}
			{...(onSearch
				? {
						filter: null,
						onInputValueChange: (text: string) => onSearch(text),
					}
				: {})}
		>
			<Combobox.Trigger
				render={
					<Button
						variant="outline"
						className="w-auto max-w-full min-w-0 justify-start whitespace-normal text-left max-sm:min-h-11 coarse:min-h-11"
					/>
				}
				aria-label={label}
			>
				{selected?.label ?? label}
			</Combobox.Trigger>
			<Combobox.Content className="max-w-[calc(100vw-2rem)]">
				<Combobox.Input
					aria-label={label.replace(/^Choose /, "Find ")}
					placeholder="Search by name…"
				/>
				{status === "loading" ? (
					<div className="px-3 py-2">
						<span role="status" className="sr-only">
							Loading options…
						</span>
						<ListSkeleton rowClassName="h-11" />
					</div>
				) : status === "error" ? (
					<Button
						variant="ghost"
						size="sm"
						className="w-full justify-start"
						onClick={onRetry}
					>
						Could not load — retry
					</Button>
				) : (
					<Combobox.Empty>No matches</Combobox.Empty>
				)}
				<Combobox.List>
					{(option: { value: string; label: string }) => (
						<Combobox.Item
							key={option.value}
							value={option}
							className="min-h-11 whitespace-normal"
						>
							{option.label}
						</Combobox.Item>
					)}
				</Combobox.List>
			</Combobox.Content>
		</Combobox>
	);
}
