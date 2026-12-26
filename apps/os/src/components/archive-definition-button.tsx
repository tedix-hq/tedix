import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { osQueryKeys } from "@/lib/os-query-options";
import { rowInUseDependents } from "@/lib/orpc-error";

type ArchiveNoun =
	| "policy pack"
	| "agent settings profile"
	| "workspace template set";

/**
 * Confirmation to archive a policy pack or agent settings profile row. If tedis still
 * use the row, the server refuses and names them; the dialog lists them and
 * confirming sends the refusal's keys back as `acknowledgeDependents`.
 */
export function ArchiveDefinitionDialog({
	open,
	onOpenChange,
	noun,
	name,
	archive,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	noun: ArchiveNoun;
	name: string;
	archive: (acknowledgeDependents?: string[]) => Promise<unknown>;
}) {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: archive,
		onSuccess: () => onOpenChange(false),
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.controlPlane() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			]),
	});
	const { reset } = mutation;
	useEffect(() => {
		if (open) reset();
	}, [open, reset]);
	const dependents = rowInUseDependents(mutation.error);
	const inUse = dependents.length > 0;

	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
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
	);
}

/** Archive button for a row; opens `ArchiveDefinitionDialog`. */
export function ArchiveDefinitionButton({
	noun,
	name,
	archive,
}: {
	noun: ArchiveNoun;
	name: string;
	archive: (acknowledgeDependents?: string[]) => Promise<unknown>;
}) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button size="sm" variant="outline" onClick={() => setOpen(true)}>
				Archive
			</Button>
			<ArchiveDefinitionDialog
				open={open}
				onOpenChange={setOpen}
				noun={noun}
				name={name}
				archive={archive}
			/>
		</>
	);
}
