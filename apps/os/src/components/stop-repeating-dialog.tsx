import { ConfirmDialog } from "@/components/confirm-dialog";
import { plainWorkText } from "@/lib/work-detail";

/** Ending a tedi's repeating task also takes back its next run, so it asks. */
export function StopRepeatingDialog({
	title,
	isPending,
	error,
	onClose,
	onConfirm,
}: {
	/** The task to stop; null keeps the dialog closed. */
	title: string | null;
	isPending: boolean;
	error?: unknown;
	onClose: () => void;
	onConfirm: () => void;
}) {
	return (
		<ConfirmDialog
			open={title !== null}
			onOpenChange={(open) => !open && onClose()}
			title="Stop repeating this task?"
			description={`“${plainWorkText(title ?? "")}” does not start again, and its next run is cancelled. A run under way is finished first. Earlier runs keep their results.`}
			confirmLabel="Stop repeating"
			pendingLabel="Stopping…"
			retryLabel="Try again"
			cancelLabel="Keep it"
			destructive
			isPending={isPending}
			error={error}
			onConfirm={onConfirm}
		/>
	);
}
