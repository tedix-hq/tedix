import { Link } from "@/components/kumo/link";
import { SectionTitle } from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableFooter,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { formatCount } from "@/lib/format";

type Area = { projectId: string; name: string; href: string };
type ProjectWork = { projectId: string | null };
type Counts = { ready: number; running: number; stuck: number; landed: number };

const columns = [
	["ready", "Ready to start"],
	["running", "Running now"],
	["stuck", "Stuck"],
	["landed", "Landed, not checked"],
] as const;

export function WorkDashboardAreas({
	areas,
	areasTruncated,
	readyForAllAgents,
	ready,
	readyTruncated,
	running,
	stuck,
	landed,
}: {
	areas: readonly Area[];
	areasTruncated?: boolean;
	readyForAllAgents?: boolean;
	ready?: readonly (ProjectWork & { ready: number })[];
	readyTruncated?: boolean;
	running: readonly ProjectWork[];
	stuck: readonly ProjectWork[];
	landed: readonly ProjectWork[];
}) {
	const byProject = new Map<string, Area & Counts>();
	for (const area of areas) {
		if (!byProject.has(area.projectId))
			byProject.set(area.projectId, {
				...area,
				ready: 0,
				running: 0,
				stuck: 0,
				landed: 0,
			});
	}
	const other: Counts = { ready: 0, running: 0, stuck: 0, landed: 0 };
	const countsFor = ({ projectId }: ProjectWork) =>
		(projectId === null ? undefined : byProject.get(projectId)) ?? other;
	for (const row of ready ?? []) countsFor(row).ready += row.ready;
	for (const row of running) countsFor(row).running++;
	for (const row of stuck) countsFor(row).stuck++;
	for (const row of landed) countsFor(row).landed++;

	const rows = [...byProject.values()].sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	const cells = (counts: Counts) =>
		columns.map(([key]) => (
			<TableCell key={key} className="text-right tabular-nums">
				{formatCount(key === "ready" && !ready ? undefined : counts[key])}
			</TableCell>
		));

	return (
		<section aria-labelledby="dash-areas" className="grid min-w-0 gap-2">
			<SectionTitle id="dash-areas">Areas</SectionTitle>
			{areasTruncated && (
				<Text role="caption" tone="secondary">
					Only the first 200 area dashboards are listed.
				</Text>
			)}
			{readyTruncated && (
				<Text role="caption" tone="secondary">
					Ready counts cover the first 500 accepted Work Items.
				</Text>
			)}
			<Table aria-labelledby="dash-areas" scrollLabel="Area counts">
				<TableHeader>
					<TableRow>
						<TableHead scope="col">Area</TableHead>
						{columns.map(([key, label]) => (
							<TableHead key={key} scope="col" className="text-right">
								{label}
								{key === "ready" && readyForAllAgents ? " (all agents)" : ""}
							</TableHead>
						))}
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((row) => (
						<TableRow key={row.projectId}>
							<TableHead scope="row" role="rowheader">
								<Link href={row.href} variant="record">
									{row.name}
								</Link>
							</TableHead>
							{cells(row)}
						</TableRow>
					))}
				</TableBody>
				{Object.values(other).some((count) => count > 0) && (
					<TableFooter>
						<TableRow>
							<TableHead scope="row" role="rowheader">
								Other work
							</TableHead>
							{cells(other)}
						</TableRow>
					</TableFooter>
				)}
			</Table>
		</section>
	);
}
