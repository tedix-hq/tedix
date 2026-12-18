import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { WorkspaceSourceCards } from "@/components/workspace-source-cards";
import type { WorkspaceSource } from "@/lib/workspace-sources";
import type { ResourceListQuery } from "./canvas-resource-list-query";
import { WorkspaceFileUpload } from "./workspace-file-upload";

export function CanvasResourceSourcesSection({
	workspaceId,
	resources,
	shownResources,
	hasSearch,
	onAddSource,
	onOpenOutput,
}: {
	workspaceId: string;
	resources: ResourceListQuery<WorkspaceSource>;
	shownResources: WorkspaceSource[];
	hasSearch: boolean;
	onAddSource?: () => void;
	onOpenOutput: (id: string) => void;
}) {
	return (
		<section
			aria-label="Connected sources"
			className="canvas-resource-section canvas-resource-sources"
		>
			<SectionEyebrow
				title="Connected sources"
				count={shownResources.length}
				variant="console"
				actions={
					onAddSource && workspaceId ? (
						<Button size="sm" variant="secondary" onClick={onAddSource}>
							Add source
						</Button>
					) : undefined
				}
			/>
			<Text as="p" role="label" tone="secondary" className="m-0">
				Accounts and files that tedis in this workspace may use, with your
				permission.
			</Text>
			{resources.isError && (
				<LoadError
					title="Connected sources are unavailable"
					error={resources.error}
					onRetry={() => void resources.refetch()}
					retrying={resources.isFetching}
				/>
			)}
			{resources.data && shownResources.length === 0 && (
				<div
					data-workspace-sources-empty
					className="grid justify-items-start gap-3 rounded-xl border border-dashed border-kumo-line p-4"
				>
					<Text as="p" role="body" tone="secondary" className="m-0">
						{hasSearch
							? "No sources match your search."
							: "No sources yet. Add an account, page or sheet that tedis in this workspace should be able to use."}
					</Text>
					{!hasSearch && onAddSource ? (
						<Button size="sm" variant="secondary" onClick={onAddSource}>
							Add source
						</Button>
					) : null}
				</div>
			)}
			{workspaceId && (
				<WorkspaceFileUpload
					workspaceId={workspaceId}
					document={false}
					label="Attach file"
				/>
			)}
			{resources.data && shownResources.length > 0 && (
				<WorkspaceSourceCards
					sources={shownResources}
					onOpenOutput={onOpenOutput}
					workspaceId={workspaceId}
				/>
			)}
		</section>
	);
}
