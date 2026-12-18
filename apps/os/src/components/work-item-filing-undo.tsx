import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";

type FilingUndoItem = {
	id: string;
	version: number;
	objectiveId: string | null;
	workClass: Parameters<typeof osApi.workItems.restoreFiling>[0]["workClass"];
	purposeExceptionExpiresAt: string | null;
};

/**
 * Undo for the newest project move in a Work Item's history. The caller shows
 * it only to owners/admins, only while the item still sits in the project it
 * was moved to and no run is live; the server enforces the same rules.
 */
export function WorkItemFilingUndo({
	item,
	restoreProjectId,
}: {
	item: FilingUndoItem;
	restoreProjectId: string | null;
}) {
	const [open, setOpen] = useState(false);
	const client = useQueryClient();
	const undo = useMutation({
		mutationFn: () =>
			osApi.workItems.restoreFiling({
				id: item.id,
				expectedWorkItemVersion: item.version,
				projectId: restoreProjectId,
				objectiveId: item.objectiveId,
				workClass: item.workClass,
				purposeExceptionExpiresAt: item.purposeExceptionExpiresAt,
			}),
		onSuccess: () => {
			setOpen(false);
			return client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			});
		},
	});
	return (
		<>
			<Button
				size="sm"
				variant="outline"
				onClick={() => {
					undo.reset();
					setOpen(true);
				}}
			>
				Undo
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={(next) => {
					if (!next) setOpen(false);
				}}
				title="Undo this move?"
				description="The Work Item goes back to the project it was in before this change."
				confirmLabel="Undo move"
				pendingLabel="Undoing…"
				isPending={undo.isPending}
				error={undo.error}
				onConfirm={() => undo.mutate()}
			/>
		</>
	);
}
