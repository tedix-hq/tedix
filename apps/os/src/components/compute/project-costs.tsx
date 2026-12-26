import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { DropdownMenuLinkItem } from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { PageSection, SectionTitle } from "@/components/kumo/page";
import { formatCount, formatUsd } from "@/lib/format";
import { UsageTable } from "./usage-table";

export function ProjectCosts({ rows }: { rows: AgentUsage["projects"] }) {
	const projectName = (row: (typeof rows)[number]) =>
		row.projectId === null
			? "No project"
			: (row.name ?? `Project ${row.projectId.slice(0, 8)}`);
	const projectHref = (id: string) =>
		`/work/projects/${encodeURIComponent(id)}`;
	return (
		<PageSection>
			<SectionTitle>Cost by project</SectionTitle>
			<UsageTable
				label="Cost by project"
				emptyTitle="No project costs in this period"
				rows={rows}
				rowKey={(row) => row.projectId ?? ""}
				nameHeader="Project"
				name={projectName}
				renderName={(row) =>
					row.projectId === null ? (
						projectName(row)
					) : (
						<Link variant="record" href={projectHref(row.projectId)}>
							{projectName(row)}
						</Link>
					)
				}
				metrics={[
					{ label: "Runs", value: (row) => formatCount(row.runs) },
					{ label: "Cost", value: (row) => formatUsd(row.costUsd) },
					{
						label: "Unpriced runs",
						value: (row) => formatCount(row.unpricedRuns),
					},
					{
						label: "Cost per completed item",
						value: (row) => formatUsd(row.costPerCompletedItemUsd),
					},
				]}
				actions={(row) =>
					row.projectId === null ? null : (
						<DropdownMenuLinkItem href={projectHref(row.projectId)}>
							Open project
						</DropdownMenuLinkItem>
					)
				}
			/>
		</PageSection>
	);
}
