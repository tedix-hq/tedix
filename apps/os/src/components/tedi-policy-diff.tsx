import { useQuery } from "@tanstack/react-query";
import type {
	ControlPlaneDiffEntry,
	PolicyPack,
} from "@tedix/api-contract/schemas/control-plane";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { CodeInline } from "@/components/kumo/code";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { policyPackDiffQueryOptions } from "@/lib/query-options/tedis";

/** `$.tools.allow` → `tools.allow`; the root path names the whole policy. */
export function policyDiffPathLabel(path: string): string {
	if (path === "$") return "Whole policy";
	return path.startsWith("$.") ? path.slice(2) : path;
}

export function policyValueLabel(value: unknown): string {
	return value === undefined ? "not set" : JSON.stringify(value);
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
	label = "Policy changes",
	emptyLabel = "These versions have the same policy rules.",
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
						<CodeInline className="break-all">
							{policyDiffPathLabel(change.path)}
						</CodeInline>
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
				<div role="status" aria-label="Loading policy changes">
					<ListSkeleton rows={1} />
				</div>
			) : diff.isError ? (
				<LoadError
					title="The changes could not be loaded"
					error={diff.error}
					onRetry={() => void diff.refetch()}
					retrying={diff.isFetching}
				/>
			) : (
				<PolicyDiffList changes={diff.data.changes} />
			)}
		</section>
	);
}
