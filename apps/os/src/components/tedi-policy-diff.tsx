import { useQuery } from "@tanstack/react-query";
import type {
	ControlPlaneDiffEntry,
	PolicyPack,
} from "@tedix/api-contract/schemas/control-plane";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";

import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { policyPackDiffQueryOptions } from "@/lib/query-options/tedis";

/** `$.tools.maxCalls` → `Tools › max calls`; the root path names everything. */
export function policyDiffPathLabel(path: string): string {
	if (path === "$") return "Everything";
	const label = (path.startsWith("$.") ? path.slice(2) : path)
		.split(".")
		.map((part) =>
			part
				.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
				.replace(/[_-]+/g, " ")
				.toLowerCase(),
		)
		.join(" › ");
	return label.charAt(0).toUpperCase() + label.slice(1);
}

function isPlain(value: unknown): value is string | number | boolean {
	return ["string", "number", "boolean"].includes(typeof value);
}

/** A value in everyday words; only nested settings fall back to their saved form. */
export function policyValueLabel(value: unknown): string {
	if (value === undefined) return "not set";
	if (value === null) return "nothing";
	if (typeof value === "boolean") return value ? "yes" : "no";
	if (typeof value === "string") return value === "" ? "empty" : `“${value}”`;
	if (typeof value === "number") return String(value);
	if (Array.isArray(value)) {
		if (value.length === 0) return "none";
		if (value.every(isPlain)) return value.map(String).join(", ");
	}
	return JSON.stringify(value);
}

/** A third check replaces the first pick. Callers decide the comparison order. */
export function toggleComparedRevision(
	selected: readonly string[],
	id: string,
	checked: boolean,
): string[] {
	if (!checked) return selected.filter((entry) => entry !== id);
	if (selected.includes(id)) return [...selected];
	return [...selected, id].slice(-2);
}

const DIFF_KIND_LABELS: Record<ControlPlaneDiffEntry["kind"], string> = {
	added: "Added",
	removed: "Removed",
	changed: "Changed",
};

const DIFF_KIND_VARIANTS: Record<ControlPlaneDiffEntry["kind"], BadgeVariant> =
	{ added: "success", removed: "error", changed: "warning" };

export function PolicyDiffList({
	changes,
	label = "What changed",
	emptyLabel = "Nothing is different between these two.",
}: {
	changes: readonly ControlPlaneDiffEntry[];
	label?: string;
	emptyLabel?: string;
}) {
	if (changes.length === 0) {
		return (
			<Text as="span" role="label" tone="secondary">
				{emptyLabel}
			</Text>
		);
	}
	return (
		<ul className="m-0 grid list-none gap-1.5 p-0" aria-label={label}>
			{changes.map((change) => (
				<li key={change.path} className="grid min-w-0 gap-0.5">
					<span className="flex min-w-0 flex-wrap items-center gap-1.5">
						<Badge variant={DIFF_KIND_VARIANTS[change.kind]}>
							{DIFF_KIND_LABELS[change.kind]}
						</Badge>
						<Text as="span" role="label" className="break-words">
							{policyDiffPathLabel(change.path)}
						</Text>
					</span>
					<Text as="span" role="label" tone="secondary" className="break-all">
						{change.kind === "added"
							? `Now ${policyValueLabel(change.after)}`
							: change.kind === "removed"
								? `Was ${policyValueLabel(change.before)}`
								: `${policyValueLabel(change.before)} → ${policyValueLabel(change.after)}`}
					</Text>
				</li>
			))}
		</ul>
	);
}

export function PolicyDiff({
	from,
	to,
	label,
}: {
	from: PolicyPack;
	to: PolicyPack;
	label: string;
}) {
	const diff = useQuery(policyPackDiffQueryOptions(from.id, to.id));
	return (
		<section aria-label={label} className="grid min-w-0 gap-1.5">
			<Text as="span" role="label" tone="secondary">
				{label}
			</Text>
			{diff.isPending ? (
				<div role="status" aria-label="Loading what changed">
					<ListSkeleton rows={1} />
				</div>
			) : diff.isError ? (
				<LoadError
					title="Could not load what changed"
					error={diff.error}
					retryLabel="Try again"
					onRetry={() => void diff.refetch()}
					retrying={diff.isFetching}
				/>
			) : (
				<PolicyDiffList changes={diff.data.changes} />
			)}
		</section>
	);
}
