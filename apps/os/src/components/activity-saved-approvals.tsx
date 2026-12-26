import { ListChecks } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Empty } from "@/components/kumo/empty";
import { LoadingArea } from "@/components/loading-area";
import { osQuery } from "@/lib/os-query-options";
import { approvalRulesQueryOptions } from "@/lib/query-options/approvals";
import {
	ActionGrantRow,
	ApplyRulesNow,
	SavedRuleRow,
} from "./activity-saved-approval-rows";

const sectionHeading =
	"m-0 px-4 pb-1 pt-3 text-kumo-subtle type-tedix-caption font-semibold";

export function ActivitySavedApprovals({ canChange }: { canChange: boolean }) {
	const rules = useQuery(approvalRulesQueryOptions());
	const grants = useQuery(
		osQuery.mcpGovernance.listActionTypeOptIns.queryOptions(),
	);
	const savedRules =
		rules.data?.items.filter((rule) => rule.decision === "approve") ?? [];
	const actionGrants = grants.data?.data ?? [];
	return (
		<>
			<h3 className={sectionHeading}>Saved approvals</h3>
			<ApplyRulesNow canChange={canChange} rules={savedRules} />
			{rules.isPending ? (
				<LoadingArea className="h-20" label="Loading saved rules" />
			) : rules.isError ? (
				<LoadError
					className="mx-4 my-3 w-auto"
					title="Saved rules could not be loaded."
					error={rules.error}
					onRetry={() => void rules.refetch()}
					retrying={rules.isFetching}
				/>
			) : savedRules.length === 0 && actionGrants.length === 0 ? (
				<Empty
					appearance="inline"
					className="px-4! py-4!"
					description="Choose “Always allow” on a decision card and that exact action stops asking. It appears here."
					icon={
						<ListChecks aria-hidden className="text-kumo-subtle" size={24} />
					}
					title="No saved rules"
				/>
			) : (
				<ul aria-label="Saved rules" className="m-0 grid list-none p-0">
					{savedRules.map((rule) => (
						<SavedRuleRow key={rule.id} rule={rule} canChange={canChange} />
					))}
					{actionGrants.map((grant) => (
						<ActionGrantRow
							key={grant.grantId}
							grant={grant}
							canChange={canChange}
						/>
					))}
				</ul>
			)}
		</>
	);
}
