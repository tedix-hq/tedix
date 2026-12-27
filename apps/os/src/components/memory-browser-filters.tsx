import {
	filterMemoryRows,
	type MemorySearch,
	type MemoryTableRow,
} from "@/lib/memory-browser";
import { curiosityStatusText } from "./memory-browser-rows";
import { Button } from "./kumo/button";
import { SearchInput } from "./kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";

function supportsConfidence(tab: MemorySearch["tab"]) {
	return tab !== "rules" && tab !== "curiosity";
}

export function filterRecentMemoryRows<T extends MemoryTableRow>(
	rows: T[],
	search: MemorySearch,
) {
	return filterMemoryRows(
		rows,
		supportsConfidence(search.tab)
			? search
			: { ...search, confidence: "all", sort: "updated" },
	);
}

export function memorySourceLabel(tab: MemorySearch["tab"]) {
	switch (tab) {
		case "decisions":
			return "Outcome";
		case "knowledge":
			return "Type";
		case "curiosity":
		case "rules":
			return "Status";
		default:
			return "Source";
	}
}

export function memorySourceText(tab: MemorySearch["tab"], value: string) {
	return tab === "curiosity"
		? curiosityStatusText(value)
		: value.replaceAll("_", " ");
}

function Choice({
	label,
	value,
	choices,
	onChange,
	disabled = false,
}: {
	label: string;
	value: string;
	choices: { value: string; label: string }[];
	onChange: (value: string) => void;
	disabled?: boolean;
}) {
	return (
		<Select
			disabled={disabled}
			value={value}
			onValueChange={(value) => {
				if (value !== null) onChange(value);
			}}
		>
			<SelectTrigger aria-label={label} className="w-full min-w-0">
				<SelectValue>
					{choices.find((choice) => choice.value === value)?.label}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{choices.map((choice) => (
					<SelectItem key={choice.value} value={choice.value}>
						{choice.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export function MemoryBrowserFilters({
	search,
	label,
	rows,
	domains,
	hasFilters,
	onChange,
}: {
	search: MemorySearch;
	label: string;
	rows: MemoryTableRow[];
	domains?: { id: string; name: string }[];
	hasFilters: boolean;
	onChange: (patch: Partial<MemorySearch>) => void;
}) {
	const confidenceAvailable = supportsConfidence(search.tab);
	const sourceLabel = memorySourceLabel(search.tab);
	const sources = [...new Set(rows.map((row) => row.source))].sort();
	const searchInput = (
		<div className="col-span-2">
			<SearchInput
				aria-label={`Search ${label.toLowerCase()}`}
				placeholder="Search memories…"
				value={search.q}
				onChange={(event) => onChange({ q: event.target.value })}
			/>
		</div>
	);
	const clear = hasFilters && (
		<div>
			<Button
				variant="ghost"
				onClick={() =>
					onChange({
						q: "",
						domain: "",
						source: "",
						confidence: "all",
						ruleScope: "all",
						ruleState: "all",
					})
				}
			>
				Clear filters
			</Button>
		</div>
	);
	// Rules are filtered by the server, so every rule can be reached.
	if (search.tab === "rules")
		return (
			<>
				<div className="grid min-w-0 grid-cols-2 gap-2 lg:grid-cols-4">
					{searchInput}
					<Choice
						label="Team or personal"
						value={search.ruleScope}
						choices={[
							{ value: "all", label: "Team and personal" },
							{ value: "organization", label: "Team" },
							{ value: "personal", label: "Personal" },
						]}
						onChange={(ruleScope) =>
							onChange({
								ruleScope: ruleScope as MemorySearch["ruleScope"],
							})
						}
					/>
					<Choice
						label="Status"
						value={search.ruleState}
						choices={[
							{ value: "all", label: "All statuses" },
							{ value: "pending", label: "Waiting for approval" },
							{ value: "active", label: "Active" },
							{ value: "retired", label: "Retired" },
						]}
						onChange={(ruleState) =>
							onChange({
								ruleState: ruleState as MemorySearch["ruleState"],
							})
						}
					/>
				</div>
				{clear}
			</>
		);
	return (
		<>
			<div className="grid min-w-0 grid-cols-2 gap-2 lg:grid-cols-5">
				{searchInput}
				{domains ? (
					<Choice
						label="Domain"
						value={search.domain}
						choices={[
							{ value: "", label: "All domains" },
							...domains.map((domain) => ({
								value: domain.id,
								label: domain.name,
							})),
						]}
						onChange={(domain) => onChange({ domain })}
					/>
				) : (
					<Choice
						label={sourceLabel}
						value={search.source}
						choices={[
							{
								value: "",
								label: `All ${sourceLabel === "Status" ? "statuses" : `${sourceLabel.toLowerCase()}s`}`,
							},
							...sources.map((source) => ({
								value: source,
								label: memorySourceText(search.tab, source),
							})),
						]}
						onChange={(source) => onChange({ source })}
					/>
				)}
				<Choice
					label="Confidence"
					disabled={!confidenceAvailable}
					value={confidenceAvailable ? search.confidence : "all"}
					choices={[
						{ value: "all", label: "Any confidence" },
						{ value: "80", label: "80% or higher" },
						{ value: "50", label: "50% or higher" },
					]}
					onChange={(confidence) =>
						onChange({ confidence: confidence as MemorySearch["confidence"] })
					}
				/>
				<div className="col-span-2 lg:col-span-1">
					<Choice
						label="Sort memories"
						value={confidenceAvailable ? search.sort : "updated"}
						choices={[
							{ value: "updated", label: "Updated: newest" },
							...(confidenceAvailable
								? [{ value: "confidence", label: "Confidence: highest" }]
								: []),
						]}
						onChange={(sort) =>
							onChange({ sort: sort as MemorySearch["sort"] })
						}
					/>
				</div>
			</div>
			{clear}
		</>
	);
}
