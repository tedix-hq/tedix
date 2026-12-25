import { useQuery } from "@tanstack/react-query";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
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
import { ListState } from "@/components/list-state";
import { formatNumber, formatPercent } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";

export function RoutingTaskLabelReport() {
	const query = useQuery(
		osQuery.routingMode.get.queryOptions({
			input: { includeTaskLabels: true },
		}),
	);
	const groups = query.data?.outcomes.taskLabels?.groups ?? [];
	return (
		<SettingsSection aria-label="Task labels over 30 days">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Task labels over 30 days</SectionTitle>
					<SectionDescription>
						Check where Tedix repeatedly assigned the wrong label for a class of
						Work. Observed labels use committed changes and model output. For
						effort, the prediction is Tedix’s size estimate. Only runs with both
						labels count toward agreement.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<ListState
					query={query}
					label="task labels"
					isEmpty={groups.length === 0}
					empty={<Text>No task label comparisons yet.</Text>}
				>
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Work class and kind</TableHead>
								<TableHead>Label</TableHead>
								<TableHead>Agreement</TableHead>
								<TableHead>Predicted → observed</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{groups.map((group) => (
								<TableRow
									key={JSON.stringify([
										group.workClass,
										group.workKind,
										group.dimension,
									])}
								>
									<TableCell className="capitalize">
										{group.workClass ?? "No class set"} · {group.workKind}
									</TableCell>
									<TableCell className="capitalize">
										{group.dimension}
									</TableCell>
									<TableCell>
										{formatPercent(group.agreementRate)} (
										{formatNumber(group.matched)} of{" "}
										{formatNumber(group.compared)})
									</TableCell>
									<TableCell>
										<ul>
											{group.comparisons.map((pair) => (
												<li
													key={JSON.stringify([pair.predicted, pair.realized])}
												>
													{pair.predicted.replaceAll("-", " ")} →{" "}
													{pair.realized?.replaceAll("-", " ") ??
														"Not recorded"}{" "}
													({formatNumber(pair.attempts)})
												</li>
											))}
										</ul>
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</ListState>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
