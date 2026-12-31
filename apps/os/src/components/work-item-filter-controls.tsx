import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { Label } from "@/components/kumo/label";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	projectDetailQueryOptions,
	projectListQueryOptions,
} from "@/lib/query-options/projects";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";

const ALL = "all";

export function FilterSelect<T extends string>({
	label,
	value,
	options,
	onChange,
	className,
	showLabel = false,
	anyLabel,
}: {
	label: string;
	value: T | undefined;
	options: Record<T, string>;
	onChange: (value: T | undefined) => void;
	className?: string;
	/** A visible label above the control; the toolbar row relies on aria-label. */
	showLabel?: boolean;
	anyLabel?: string;
}) {
	const id = useId();
	const items = { [ALL]: anyLabel ?? `Any ${label.toLowerCase()}`, ...options };
	const select = (
		<Select
			value={value ?? ALL}
			items={items}
			onValueChange={(next) =>
				onChange(!next || next === ALL ? undefined : (next as T))
			}
		>
			<SelectTrigger
				id={id}
				aria-label={showLabel ? undefined : label}
				className={className ?? "w-full"}
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{Object.entries<string>(items).map(([key, text]) => (
					<SelectItem key={key} value={key}>
						{text}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
	if (!showLabel) return select;
	return (
		<div className="grid min-w-0 gap-1">
			<Label htmlFor={id}>{label}</Label>
			{select}
		</div>
	);
}

/** The title box keeps what was typed and writes the URL once typing pauses. */
export function TitleSearch({
	value,
	onChange,
	includeReason = false,
}: {
	value: string | undefined;
	onChange: (q: string | undefined) => void;
	includeReason?: boolean;
}) {
	const [text, setText] = useState(value ?? "");
	useEffect(() => setText(value ?? ""), [value]);
	useEffect(() => {
		const next = text.trim() || undefined;
		if (next === (value?.trim() || undefined)) return;
		const timer = setTimeout(() => onChange(next), 300);
		return () => clearTimeout(timer);
	}, [text, value, onChange]);
	return (
		<SearchInput
			aria-label={
				includeReason ? "Search by title or reason" : OS_COPY.work.searchTitle
			}
			placeholder={
				includeReason ? "Title or reason" : OS_COPY.work.searchTitlePlaceholder
			}
			maxLength={200}
			containerClassName="w-full"
			value={text}
			onChange={(event) => setText(event.target.value)}
		/>
	);
}

/** Keeps one project's Work. */
export function WorkProjectFilter({
	project,
	onChange,
	className,
}: {
	project: string | undefined;
	onChange: (project: string | undefined) => void;
	className?: string;
}) {
	const projects = useQuery(projectListQueryOptions(100));
	const names = Object.fromEntries(
		(projects.data?.data ?? []).map((row) => [row.id, row.name]),
	);
	// The list holds the first 100; a link can name a later project.
	const unlisted = Boolean(project && projects.data && !names[project]);
	const selected = useQuery({
		...projectDetailQueryOptions(project ?? ""),
		enabled: unlisted,
	});
	return (
		<FilterSelect
			label={OS_COPY.work.project}
			value={project}
			anyLabel={germanCopy("Any project", "Alle Projekte")}
			options={
				project && !names[project]
					? { ...names, [project]: selected.data?.name ?? "Selected project" }
					: names
			}
			className={className}
			onChange={onChange}
		/>
	);
}
