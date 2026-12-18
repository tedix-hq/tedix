import { LoadError } from "@/components/kumo/alert";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { WorkspaceAppCards } from "@/components/workspace-app-cards";
import type { CanvasDocSelection } from "@/lib/canvas-search";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { ResourceListQuery } from "./canvas-resource-list-query";

type ResourceApp = Pick<OsGadget, "id" | "name" | "description">;

export function CanvasResourceAppsSection({
	workspaceId,
	gadgets,
	shownGadgets,
	selectedDoc,
	onSelectGadget,
}: {
	workspaceId: string;
	gadgets: ResourceListQuery<ResourceApp>;
	shownGadgets: ResourceApp[];
	selectedDoc: CanvasDocSelection | null;
	onSelectGadget: (id: string) => void;
}) {
	if (!gadgets.isError && shownGadgets.length === 0) return null;

	return (
		<section className="canvas-resource-section canvas-resource-apps">
			<SectionEyebrow
				title="Apps"
				count={shownGadgets.length}
				variant="console"
			/>
			{gadgets.isError && (
				<LoadError
					title="Apps are unavailable"
					error={gadgets.error}
					onRetry={() => {
						void gadgets.refetch();
					}}
					retrying={gadgets.isFetching}
				/>
			)}
			{shownGadgets.length > 0 && (
				<WorkspaceAppCards
					workspaceId={workspaceId}
					gadgets={shownGadgets}
					selectedGadgetId={
						selectedDoc?.type === "gadget"
							? selectedDoc.id
							: selectedDoc?.type === "output"
								? (selectedDoc.linkedGadgetId ?? null)
								: null
					}
					onOpen={onSelectGadget}
				/>
			)}
		</section>
	);
}
