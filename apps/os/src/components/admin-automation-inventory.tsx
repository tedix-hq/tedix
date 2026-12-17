import { useInfiniteQuery } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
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
import { ListState } from "@/components/list-state";
import { formatCount } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";

export function AdminAutomationInventory() {
	const inventory = useInfiniteQuery(
		osQuery.organizations.listAutomationInventory.infiniteOptions({
			input: (after: string | undefined) => ({ after, limit: 5 }),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextCursor ?? undefined,
		}),
	);
	const rows =
		inventory.data?.pages.flatMap((page) => page.organizations) ?? [];
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Automations by organization</SectionTitle>
					<SectionDescription>
						See how many skill schedules, factories, and app triggers each
						organization has.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<ListState
				query={{
					...inventory,
					refetch: inventory.isFetchNextPageError
						? inventory.fetchNextPage
						: inventory.refetch,
				}}
				label="Automation counts"
				isEmpty={rows.length === 0}
				empty={<Text as="p">No organizations to show.</Text>}
			>
				<Table scrollLabel="Automations by organization">
					<TableHeader>
						<TableRow>
							<TableHead scope="col">Organization</TableHead>
							<TableHead scope="col">Skill schedules</TableHead>
							<TableHead scope="col">Factories</TableHead>
							<TableHead scope="col">App triggers</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.map((row) => (
							<TableRow key={row.organizationId}>
								<TableCell>
									<Text weight="medium">{row.organizationName}</Text>
									<Text role="label" tone="mono-secondary">
										{row.organizationId}
									</Text>
								</TableCell>
								<TableCell>{formatCount(row.skillSchedules)}</TableCell>
								<TableCell>
									{formatCount(
										Object.values(row.factories).reduce(
											(total, count) => total + count,
											0,
										),
									)}
								</TableCell>
								<TableCell>
									{formatCount(
										row.osAppTriggers.enabled + row.osAppTriggers.disabled,
									)}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
				{inventory.hasNextPage && !inventory.isFetchNextPageError ? (
					<div>
						<Button
							variant="secondary"
							disabled={inventory.isFetchingNextPage}
							loading={inventory.isFetchingNextPage}
							onClick={() => void inventory.fetchNextPage()}
						>
							Load more
						</Button>
					</div>
				) : null}
			</ListState>
		</PageSection>
	);
}
