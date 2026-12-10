import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { osQueryKeys } from "@/lib/os-query-options";
import { rowInUseDependents } from "@/lib/orpc-error";

/**
 * Archive button for a policy pack or runtime profile row. If tedis still use
 * the row, the server refuses and names them; the dialog lists them and
 * confirming sends the refusal's keys back as `acknowledgeDependents`.
 */
export function ArchiveDefinitionButton({
	noun,
	name,
	archive,
}: {
	noun: "policy pack" | "runtime profile" | "workspace template set";
	name: string;
	archive: (acknowledgeDependents?: string[]) => Promise<unknown>;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const mutation = useMutation({
		mutationFn: archive,
		onSuccess: () => setOpen(false),
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.controlPlane() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			]),
	});
	const dependents = rowInUseDependents(mutation.error);
	const inUse = dependents.length > 0;

	return (
		<>
			<Button
				size="sm"
				variant="outline"
				onClick={() => {
					mutation.reset();
					setOpen(true);
				}}
			>
				Archive
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={`Archive ${name}?`}
				description={
					inUse
						? `This ${noun} is still in use: ${dependents.map((d) => d.label).join("; ")}. Archiving it will stop these uses.`
						: `This archives the ${noun}. It stays in the list as archived.`
				}
				confirmLabel={inUse ? "Archive anyway" : "Archive"}
				pendingLabel="Archiving…"
				retryLabel="Try again"
				destructive
				isPending={mutation.isPending}
				error={inUse ? undefined : mutation.error}
				onConfirm={() =>
					mutation.mutate(inUse ? dependents.map((d) => d.key) : undefined)
				}
			/>
		</>
	);
}
