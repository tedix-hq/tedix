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
		label: "Days a saved lesson stays in recall",
		kind: "number",
		hint: "Applies to lessons saved from now on.",
	},
	activeNoteLimit: {
		label: "Lessons in recall at once",
		kind: "number",
		hint: "Lowering it removes nothing; new lessons wait until there is room.",
	},
	digestDays: { label: "Days shown in the change digest", kind: "number" },
	digestLimit: { label: "Changes shown in the digest", kind: "number" },
	learnFromRunReports: {
		label: "Learn from finished runs",
		kind: "boolean",
		hint: "Any layer can turn this off for the layers below it.",
	},
	learnFromOwnerChat: {
		label: "Learn from “Remember for this workspace”",
		kind: "boolean",
		hint: "Any layer can turn this off for the layers below it.",
	},
	reviewRunReports: {
		label: "Review run lessons, even in Automatic",
		kind: "boolean",
		hint: "Any layer can require review.",
	},
	reviewOwnerChat: {
		label: "Review chat decisions, even in Automatic",
		kind: "boolean",
		hint: "Any layer can require review.",
	},
	consolidationDays: {
		label: "Renew a repeated lesson after (days, 0 = never)",
		kind: "number",
	},
	minLessonChars: { label: "Shortest lesson (characters)", kind: "number" },
	maxLessonChars: { label: "Longest lesson (characters)", kind: "number" },
	resultExcerptChars: {
		label: "Run result a lesson must quote from (characters)",
		kind: "number",
	},
	extraExclusions: {
		label: "Extra words that keep a lesson out",
		kind: "list",
		hint: "One per line. Added to the platform's list and to other layers; stored lessons that match leave recall but are not deleted.",
	},
	dedupStrategy: { label: "Treat as a duplicate", kind: "dedup" },
	extractionGuidance: {
		label: "Guidance for suggested lessons",
		kind: "text",
		hint: "Shown to the agent as data when it suggests a lesson from a run.",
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
