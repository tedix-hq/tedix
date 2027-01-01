import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { Combobox } from "@/components/kumo/combobox";
import { Label } from "@/components/kumo/label";
import {
	activeWorkspacesQueryOptions,
	workspaceDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";

export function TaskWorkspaceField({
	value,
	onChange,
	disabled,
}: {
	value: string | null;
	onChange: (value: string | null) => void;
	disabled: boolean;
}) {
	const labelId = useId();
	const [open, setOpen] = useState(false);
	const [search, setSearch] = useState("");
	const [query, setQuery] = useState("");
	useEffect(() => {
		const timeout = window.setTimeout(() => setQuery(search.trim()), 200);
		return () => window.clearTimeout(timeout);
	}, [search]);
	const choices = useQuery({
		...activeWorkspacesQueryOptions(query || undefined, true),
		enabled: open && query === search.trim(),
	});
	const current = useQuery({
		...workspaceDetailQueryOptions(value ?? ""),
		enabled: Boolean(value),
		retry: false,
	});
	const noWorkspace = { id: null, name: OS_COPY.work.noWorkspace };
	const items: { id: string | null; name: string }[] = [
		...(search.trim() ? [] : [noWorkspace]),
		...(query === search.trim() ? (choices.data?.items ?? []) : []),
	];
	const selected = value
		? (items.find(({ id }) => id === value) ?? {
				id: value,
				name:
					current.data?.workspace.name ??
					(current.isPending
						? OS_COPY.work.workspaceLoading
						: OS_COPY.work.workspaceUnavailable),
			})
		: noWorkspace;
	const searchLabel = germanCopy("Search workspaces", "Arbeitsbereiche suchen");
	return (
		<>
			<Label>
				<span id={labelId}>{OS_COPY.work.workspace}</span>
			</Label>
			<Combobox
				items={items}
				value={selected}
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					if (!next) setSearch("");
				}}
				onInputValueChange={(text, details) => {
					if (details.reason === "input-change") setSearch(text);
				}}
				itemToStringLabel={(item) => item.name}
				isItemEqualToValue={(a, b) => a.id === b.id}
				onValueChange={(item) => {
					if (item) onChange(item.id);
				}}
				filter={null}
				disabled={disabled}
			>
				<Combobox.TriggerValue
					aria-labelledby={labelId}
					className="w-full min-w-0"
				>
					{() => <span className="truncate">{selected.name}</span>}
				</Combobox.TriggerValue>
				<Combobox.Content className="max-w-[calc(100vw-2rem)]">
					<Combobox.Input aria-label={searchLabel} placeholder={searchLabel} />
					<Combobox.Empty>
						{choices.isError
							? germanCopy(
									"Could not load workspaces.",
									"Arbeitsbereiche konnten nicht geladen werden.",
								)
							: choices.isPending || search.trim() !== query
								? OS_COPY.work.workspaceLoading
								: germanCopy(
										"No matching workspaces.",
										"Keine passenden Arbeitsbereiche.",
									)}
					</Combobox.Empty>
					<Combobox.List>
						{(item: typeof selected) => (
							<Combobox.Item
								key={item.id ?? "none"}
								value={item}
								className="wrap-anywhere"
							>
								{item.name}
							</Combobox.Item>
						)}
					</Combobox.List>
				</Combobox.Content>
			</Combobox>
		</>
	);
}
