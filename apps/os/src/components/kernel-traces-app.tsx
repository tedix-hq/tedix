import { useQuery } from "@tanstack/react-query";
import { KernelTraceBundleFileNameSchema } from "@tedix/api-contract/contracts/harness";
import { canViewKernelTraces } from "@tedix/api-contract/schemas/os-kernel-traces";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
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
import {
	kernelTraceBundleFileQueryOptions,
	kernelTraceBundlesQueryOptions,
} from "@/lib/os-query-options";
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
	const [openRunId, setOpenRunId] = useState<string | null>(null);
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
				<>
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
								<TableHead scope="col">Files</TableHead>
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
									<TableCell label="Files">
										<Button
											variant="outline"
											size="sm"
											aria-pressed={openRunId === bundle.runId}
											onClick={() =>
												setOpenRunId(
													openRunId === bundle.runId ? null : bundle.runId,
												)
											}
										>
											{openRunId === bundle.runId ? "Hide files" : "Files"}
										</Button>
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
					{openRunId && authority.data?.organization.id && (
						<KernelTraceFiles
							key={openRunId}
							organizationId={authority.data.organization.id}
							runId={openRunId}
						/>
					)}
				</>
			)}
		</PageSection>
	);
}

function KernelTraceFiles({
	organizationId,
	runId,
}: {
	organizationId: string;
	runId: string;
}) {
	const [fileName, setFileName] = useState<
		(typeof KernelTraceBundleFileNameSchema.options)[number] | null
	>(null);
	return (
		<section aria-label={`Files for ${runId}`}>
			<Text>Redacted files for {runId}. Reads are audited.</Text>
			<div>
				{KernelTraceBundleFileNameSchema.options.map((name) => (
					<Button
						key={name}
						variant="outline"
						size="sm"
						aria-pressed={fileName === name}
						onClick={() => setFileName(name)}
					>
						{name}
					</Button>
				))}
			</div>
			{fileName && (
				<KernelTraceFileContent
					organizationId={organizationId}
					runId={runId}
					fileName={fileName}
				/>
			)}
		</section>
	);
}

function KernelTraceFileContent({
	organizationId,
	runId,
	fileName,
}: {
	organizationId: string;
	runId: string;
	fileName: (typeof KernelTraceBundleFileNameSchema.options)[number];
}) {
	const file = useQuery(
		kernelTraceBundleFileQueryOptions(organizationId, runId, fileName),
	);
	if (file.isPending) return <ListSkeleton rows={2} />;
	if (file.isError)
		return (
			<LoadError
				title="Trace file could not be loaded"
				error={file.error}
				onRetry={() => void file.refetch()}
				retrying={file.isFetching}
			/>
		);
	return (
		<pre className="overflow-auto whitespace-pre-wrap break-words">
			{file.data.content}
		</pre>
	);
}
