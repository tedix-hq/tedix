import { Suspense, type Dispatch, type SetStateAction } from "react";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { CanvasStagePending } from "@/routes/-pending";
import { WorkspaceConnectionsBody } from "./canvas-connections";

export function CanvasAddSourceDialog({
	workspaceId,
	addSourceOpen,
	setAddSourceOpen,
}: {
	workspaceId: string | null;
	addSourceOpen: boolean;
	setAddSourceOpen: Dispatch<SetStateAction<boolean>>;
}) {
	return (
		<Dialog
			open={workspaceId !== null && addSourceOpen}
			onOpenChange={setAddSourceOpen}
		>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>Add a connected source</DialogTitle>
					<DialogDescription>
						Attach an account or file from a connected app. Tedis still need
						permission and approval to use it.
					</DialogDescription>
				</DialogHeader>
				{workspaceId !== null ? (
					<Suspense fallback={<CanvasStagePending />}>
						<WorkspaceConnectionsBody
							workspaceId={workspaceId}
							documentType={null}
						/>
					</Suspense>
				) : null}
			</DialogContent>
		</Dialog>
	);
}
