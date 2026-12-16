import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	PageSection,
	SectionDescription,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { tediNamesQueryOptions } from "@/lib/query-options/tedis";

export function BrainSharedKnowledge() {
	useOsFormattingPreferences();
	const query = useQuery(
		osQuery.flywheelHealth.getKnowledgeMarketReport.queryOptions({
			input: {},
			staleTime: 60_000,
		}),
	);
	const report = query.data;
	const roster = useQuery({
		...tediNamesQueryOptions(),
		enabled: Boolean(report?.tedis.length),
	});
	const names = new Map(
		roster.data?.data.map((tedi) => [tedi.id, tedi.displayName ?? tedi.name]),
	);
	const tediName = (id: string) => names.get(id) ?? id;

	return (
		<PageSection aria-labelledby="brain-shared-knowledge-title">
			<SectionHeading>
				<SectionTitle id="brain-shared-knowledge-title">
					Shared knowledge
				</SectionTitle>
				<SectionDescription>
					Whose skills other tedis ran and whose facts they cited in the last{" "}
					{report?.window.days ?? 14} days.
				</SectionDescription>
			</SectionHeading>
			{query.isPending && (
				<div role="status" aria-label="Loading shared knowledge">
					<ListSkeleton rows={4} rowClassName="h-10" />
				</div>
			)}
			{query.isError && (
				<LoadError
					title="Shared knowledge could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			)}
			{report && (
				<>
					{report.tedis.length === 0 ? (
						<Text role="body" tone="secondary">
							No tedi skill or fact activity was found in this period.
						</Text>
					) : (
						<Table aria-label="Knowledge use by tedi" mobileLayout="stacked">
							<TableHeader>
								<TableRow>
									<TableHead scope="col">Tedi</TableHead>
									<TableHead scope="col">Skills used by others</TableHead>
									<TableHead scope="col">Runs by others</TableHead>
									<TableHead scope="col">Fact citations by others</TableHead>
									<TableHead scope="col">Runs using own skills (%)</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{report.tedis.map(({ tediId, repute, localness }) => (
									<TableRow key={tediId}>
										<TableCell label="Tedi" className="font-medium">
											{tediName(tediId)}
										</TableCell>
										<TableCell label="Skills used by others">
											{formatCount(repute.skillsUsedByOthers)}
										</TableCell>
										<TableCell label="Runs by others">
											{formatCount(repute.executionsByOthers)}
										</TableCell>
										<TableCell label="Fact citations by others">
											{formatCount(repute.factCitationsByOthers)}
										</TableCell>
										<TableCell label="Runs using own skills (%)">
											{localness.selfShare === null
												? "No runs"
												: formatPercent(localness.selfShare)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
					{report.orgRollup.pairFlows.length > 0 && (
						<details>
							<summary className="cursor-pointer type-tedix-body font-medium">
								Who ran whose skills
							</summary>
							<Table
								aria-label="Skill runs between tedis"
								mobileLayout="stacked"
							>
								<TableHeader>
									<TableRow>
										<TableHead scope="col">Skill owner</TableHead>
										<TableHead scope="col">Tedi that ran it</TableHead>
										<TableHead scope="col">Runs</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{report.orgRollup.pairFlows.map((flow) => (
										<TableRow key={`${flow.ownerTediId}:${flow.userTediId}`}>
											<TableCell label="Skill owner">
												{tediName(flow.ownerTediId)}
											</TableCell>
											<TableCell label="Tedi that ran it">
												{tediName(flow.userTediId)}
											</TableCell>
											<TableCell label="Runs">
												{formatCount(flow.executions)}
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						</details>
					)}
					<Text role="caption" tone="secondary">
						Fact citations are attributed to the tedi the fact is scoped to.
						Organization-wide facts have no tedi attribution.
					</Text>
					{report.caveats.length > 0 && (
						<details className="type-tedix-caption text-kumo-subtle">
							<summary className="cursor-pointer">How use is counted</summary>
							<ul className="mt-2 list-disc space-y-1 ps-5">
								{report.caveats.map((caveat) => (
									<li key={caveat}>{caveat}</li>
								))}
							</ul>
						</details>
					)}
				</>
			)}
		</PageSection>
	);
}
