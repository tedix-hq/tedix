import type {
	MemoryPolicy,
	MemoryPolicyField,
	MemoryPolicyOverrides,
} from "@tedix/api-contract/schemas/memory-policy";
import { Input } from "./kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";
import { Switch } from "./kumo/switch";
import { Textarea } from "./kumo/textarea";

type Kind = "number" | "boolean" | "dedup" | "list" | "text";

export const FIELDS: Record<
	MemoryPolicyField,
	{ label: string; kind: Kind; hint?: string }
> = {
	retentionDays: {
		label: "Days a saved note stays in use",
		kind: "number",
		hint: "Applies to notes saved from now on.",
	},
	activeNoteLimit: {
		label: "Notes in use at the same time",
		kind: "number",
		hint: "Lowering it removes nothing; new notes wait until there is room.",
	},
	digestDays: { label: "Days covered by “What changed”", kind: "number" },
	digestLimit: { label: "Changes listed in “What changed”", kind: "number" },
	learnFromRunReports: {
		label: "Learn from finished tasks",
		kind: "boolean",
		hint: "Off here also means off for the workspaces and tedis this covers.",
	},
	learnFromOwnerChat: {
		label: "Learn from “Remember for this workspace”",
		kind: "boolean",
		hint: "Off here also means off for the workspaces and tedis this covers.",
	},
	reviewRunReports: {
		label: "Review notes from tasks, even when learning automatically",
		kind: "boolean",
		hint: "On here also means on for the workspaces and tedis this covers.",
	},
	reviewOwnerChat: {
		label: "Review decisions from chat, even when learning automatically",
		kind: "boolean",
		hint: "On here also means on for the workspaces and tedis this covers.",
	},
	consolidationDays: {
		label: "Renew a repeated note after (days, 0 = never)",
		kind: "number",
	},
	minLessonChars: { label: "Shortest note (characters)", kind: "number" },
	maxLessonChars: { label: "Longest note (characters)", kind: "number" },
	resultExcerptChars: {
		label: "Task result a note must quote from (characters)",
		kind: "number",
	},
	extraExclusions: {
		label: "Extra words that keep a note out",
		kind: "list",
		hint: "One per line. Added to the Tedix list and to lists set elsewhere. Saved notes that match stop being used but are not deleted.",
	},
	dedupStrategy: { label: "Treat as a duplicate", kind: "dedup" },
	extractionGuidance: {
		label: "Guidance for suggested notes",
		kind: "text",
		hint: "Given to the tedi when it suggests a note from a task.",
	},
};

const DEDUP: Record<MemoryPolicy["dedupStrategy"], string> = {
	topic: "Same topic",
	topic_or_wording: "Same topic or wording",
	similar_wording: "Same topic or similar wording",
};

export function show(field: MemoryPolicyField, value: unknown) {
	if (field === "dedupStrategy")
		return DEDUP[value as MemoryPolicy["dedupStrategy"]];
	if (typeof value === "boolean") return value ? "Yes" : "No";
	if (Array.isArray(value)) return value.length ? value.join(", ") : "None";
	if (value === "") return "None";
	return String(value);
}

export function FieldEditor({
	field,
	value,
	onChange,
}: {
	field: MemoryPolicyField;
	value: unknown;
	onChange: (value: unknown) => void;
}) {
	const { kind, label } = FIELDS[field];
	if (kind === "boolean")
		return (
			<Switch
				size="sm"
				aria-label={label}
				checked={Boolean(value)}
				onCheckedChange={(next) => onChange(next)}
			/>
		);
	if (kind === "dedup")
		return (
			<Select value={String(value)} onValueChange={(next) => onChange(next)}>
				<SelectTrigger aria-label={label} size="sm">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{Object.entries(DEDUP).map(([key, text]) => (
						<SelectItem key={key} value={key}>
							{text}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		);
	if (kind === "list" || kind === "text")
		return (
			<Textarea
				aria-label={label}
				rows={3}
				maxLength={kind === "text" ? 600 : 2000}
				value={Array.isArray(value) ? value.join("\n") : String(value ?? "")}
				onChange={(event) =>
					onChange(
						kind === "list"
							? event.target.value.split("\n").map((term) => term.trimStart())
							: event.target.value,
					)
				}
			/>
		);
	return (
		<Input
			size="sm"
			type="number"
			aria-label={label}
			value={String(value ?? "")}
			onChange={(event) =>
				onChange(event.target.value === "" ? "" : Number(event.target.value))
			}
		/>
	);
}

/** Remove blank exclusion lines before a save. */
export function cleaned(draft: MemoryPolicyOverrides): MemoryPolicyOverrides {
	return draft.extraExclusions
		? {
				...draft,
				extraExclusions: draft.extraExclusions
					.map((term) => term.trim())
					.filter(Boolean),
			}
		: draft;
}
