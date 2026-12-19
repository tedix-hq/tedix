import { useQuery } from "@tanstack/react-query";
import { Link } from "@/components/kumo/link";
import { CopyableId } from "@/components/kumo/page-shell";
import { sentenceCase } from "@/lib/format";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";

/** Links a budget to the project, work group or Work Item it applies to. */
export function BudgetScopeLink({
	scopeType,
	scopeId,
	scopeName,
}: {
	scopeType: string;
	scopeId: string;
	scopeName?: string;
}) {
	const work = useQuery({
		...workItemDetailQueryOptions(scopeId),
		enabled: scopeType === "work_item",
		retry: false,
	});
	if (scopeType === "work_item")
		return (
			<Link variant="record" href={`/work/items/${scopeId}`}>
				{work.data?.workItem.title || "Work Item"}
			</Link>
		);
	const href =
		scopeType === "project"
			? `/work/projects/${scopeId}`
			: scopeType === "case"
				? `/work/cases/${scopeId}`
				: undefined;
	if (!href) return <span>{scopeName || sentenceCase(scopeType)}</span>;
	const scope = scopeType === "project" ? "project" : "work group";
	return (
		<div className="grid justify-items-start">
			<Link variant="record" href={href}>
				{scopeName || `${sentenceCase(scope)} name not listed`}
			</Link>
			{!scopeName ? <CopyableId value={scopeId} label={`${scope} ID`} /> : null}
		</div>
	);
}
