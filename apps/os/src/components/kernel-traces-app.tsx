import { useQuery } from "@tanstack/react-query";
import { canViewKernelTraces } from "@tedix/api-contract/schemas/os-kernel-traces";
import { LoadError } from "@/components/kumo/alert";
import {
	PageSection,
	SectionHeader,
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
import { ListSkeleton } from "@/components/list-skeleton";
import { formatBytes, useOsFormattingPreferences } from "@/lib/format";
import { kernelTraceBundlesQueryOptions } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const outcomes = {
	success: "Succeeded",
	partial: "Partial",
	failure: "Failed",
	escalated: "Escalated",
	aborted: "Aborted",
	unknown: "Unknown",
};

export function KernelTracesApp({ limit }: { limit: number }) {
	const authority = useOsOperationalContext();
	const admin = canViewKernelTraces(authority.data?.authority?.role);
	const traces = useQuery({
		...kernelTraceBundlesQueryOptions(limit),
		enabled: admin,
	});
	useOsFormattingPreferences();

	return (
		<PageSection aria-label="Home kernel traces">
			<SectionHeader>
				<SectionTitle>Home kernel traces</SectionTitle>
			</SectionHeader>
			{authority.isPending ? (
				<ListSkeleton rows={2} />
			) : authority.isError ? (
				<LoadError
					title="Organization access could not be checked"
					error={authority.error}
					onRetry={() => void authority.refetch()}
					retrying={authority.isFetching}
				/>
			) : !admin ? (
				<Text>Organization admins and owners can view these traces.</Text>
			) : traces.isPending ? (
				<ListSkeleton rows={2} />
			) : traces.isError ? (
				<LoadError
					title="Kernel traces could not be loaded"
					error={traces.error}
					onRetry={() => void traces.refetch()}
					retrying={traces.isFetching}
				/>
			) : traces.data.bundles.length === 0 ? (
				<Text>No Home kernel trace bundles have been recorded yet.</Text>
			) : (
				<Table
					aria-label="Recent Home kernel trace bundles"
					mobileLayout="stacked"
				>
					<TableHeader>
						<TableRow>
							<TableHead scope="col">Run</TableHead>
							<TableHead scope="col">Time</TableHead>
							<TableHead scope="col">Size</TableHead>
							<TableHead scope="col">Outcome</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{traces.data.bundles.map((bundle) => (
							<TableRow key={bundle.id}>
								<TableCell label="Run" className="break-all">
									{bundle.runId}
								</TableCell>
								<TableCell label="Time">
									<time dateTime={bundle.createdAt}>
										{absoluteTime(bundle.createdAt)}
									</time>
								</TableCell>
								<TableCell label="Size">
									{bundle.sizeBytes == null
										? "Unavailable"
										: formatBytes(bundle.sizeBytes)}
								</TableCell>
								<TableCell label="Outcome">
									{outcomes[bundle.outcome ?? "unknown"]}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
		</PageSection>
	);
}
