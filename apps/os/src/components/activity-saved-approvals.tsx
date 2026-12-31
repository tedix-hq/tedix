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
			<h3 className={sectionHeading}>
				{germanCopy("Saved approvals", "Gespeicherte Genehmigungen")}
			</h3>
			<ApplyRulesNow canChange={canChange} rules={savedRules} />
			{rules.isPending ? (
				<LoadingArea
					className="h-20"
					label={germanCopy(
						"Loading saved rules",
						"Gespeicherte Regeln werden geladen",
					)}
				/>
			) : rules.isError ? (
				<LoadError
					className="mx-4 my-3 w-auto"
					title={germanCopy(
						"Saved rules could not be loaded.",
						"Gespeicherte Regeln konnten nicht geladen werden.",
					)}
					error={rules.error}
					onRetry={() => void rules.refetch()}
					retrying={rules.isFetching}
				/>
			) : savedRules.length === 0 && actionGrants.length === 0 ? (
				<Empty
					appearance="inline"
					className="px-4! py-4!"
					description={germanCopy(
						"Choose “Always allow” on a decision card and that exact action stops asking. It appears here.",
						"Wähle auf einer Entscheidungskarte „Immer erlauben“. Für genau diese Aktion entfällt die Rückfrage und die Regel erscheint hier.",
					)}
					icon={
						<ListChecks aria-hidden className="text-kumo-subtle" size={24} />
					}
					title={germanCopy("No saved rules", "Keine gespeicherten Regeln")}
				/>
			) : (
				<ul
					aria-label={germanCopy("Saved rules", "Gespeicherte Regeln")}
					className="m-0 grid list-none p-0"
				>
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
import { germanCopy } from "@/shared/os-copy-de";
