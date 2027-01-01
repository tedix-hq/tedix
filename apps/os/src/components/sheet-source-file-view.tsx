import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { SheetSourceLocator } from "@tedix/api-contract/schemas/os-sheet-source";
import { FileOutputView } from "@/components/file-output-view";
import { SavedOutputContentView } from "@/components/saved-output-content";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { DetailLayout } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { OutputDetailBack } from "@/components/output-detail-pending";
import { copyText } from "@/hooks/use-copy-text";
import { osQuery } from "@/lib/os-query-options";
import { sheetSourceHref, sheetSourceLocation } from "@/lib/sheet-source-link";

export function CopyFileVersionLink({
	outputId,
	revision,
}: {
	outputId: string;
	revision: number;
}) {
	return (
		<Button
			variant="outline"
			size="sm"
			className="max-sm:min-h-11"
			onClick={async () => {
				const url = new URL(
					sheetSourceHref({ outputId, revision }),
					window.location.origin,
				);
				if (await copyText(url.href)) toast.success("File version link copied");
				else toast.error("Could not copy the link");
			}}
		>
			Copy version link
		</Button>
	);
}

export function SheetSourceFileView({
	outputId,
	source,
	cellLocation,
}: {
	outputId: string;
	source?: { revision: number; locator?: SheetSourceLocator };
	cellLocation?: string;
}) {
	const query = useQuery({
		...osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revision: source?.revision },
		}),
		enabled: !!source,
		staleTime: 0,
	});
	const content = query.data?.revisions.find(
		({ revision }) => revision === source?.revision,
	)?.content;
	const file = content?.kind === "document" ? content.file : undefined;
	const savedOutput = source?.locator ? undefined : content;
	return (
		<DetailLayout
			className="output-detail-reading"
			back={<OutputDetailBack />}
			title={
				source?.locator
					? "Original source"
					: file
						? "Original file"
						: "Saved file version"
			}
			isPending={!!source && query.isFetching}
		>
			{source && query.isFetching ? null : source &&
			  (file || savedOutput) &&
			  !query.isError ? (
				<>
					<Text as="p" role="body">
						Version {source.revision}
						{source.locator ? ` · ${sheetSourceLocation(source.locator)}` : ""}
					</Text>
					{savedOutput && !file && (
						<Text as="p" role="body">
							<Link
								to="/outputs/$outputId"
								params={{ outputId }}
								search={{}}
								className="underline underline-offset-2"
							>
								Open current version
							</Link>
						</Text>
					)}
					{file ? (
						<FileOutputView
							key={`${file.workspaceId}:${file.resourceId}`}
							{...file}
							sourceLocator={source.locator}
							fileVersion={
								source.locator
									? undefined
									: { outputId, revision: source.revision }
							}
							embedded
						/>
					) : (
						savedOutput && (
							<SavedOutputContentView
								outputId={outputId}
								cellLocation={cellLocation}
								content={savedOutput}
							/>
						)
					)}
				</>
			) : (
				<LoadError
					title="This source could not be opened"
					help="The file version may be unavailable or you may not have access."
					onRetry={
						source && query.isError ? () => void query.refetch() : undefined
					}
				/>
			)}
		</DetailLayout>
	);
}
