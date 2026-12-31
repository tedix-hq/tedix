import { useId, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Label } from "@/components/kumo/label";
import { Textarea } from "@/components/kumo/textarea";
import { germanCopy } from "@/shared/os-copy-de";

/** Room for a sentence or two; the server accepts 2,000 characters. */
const REASON_MAX = 1000;

/** Refuse a request and, if the person wants to, say why. */
export function RejectApprovalDialog({
	open,
	busy,
	title,
	onOpenChange,
	onReject,
}: {
	open: boolean;
	busy: boolean;
	/** The request, already safe to show. */
	title: string;
	onOpenChange: (open: boolean) => void;
	onReject: (reason?: string) => void;
}) {
	const [reason, setReason] = useState("");
	const reasonId = useId();
	return (
		<ConfirmDialog
			title={germanCopy("Reject this request?", "Diese Anfrage ablehnen?")}
			description={germanCopy(
				`${title}. It will not happen.`,
				`${title}. Die Aktion wird nicht ausgeführt.`,
			)}
			confirmLabel={germanCopy("Reject", "Ablehnen")}
			pendingLabel={germanCopy("Rejecting…", "Wird abgelehnt …")}
			open={open}
			onOpenChange={onOpenChange}
			isPending={busy}
			onConfirm={() => {
				onOpenChange(false);
				onReject(reason.trim() || undefined);
			}}
		>
			<div className="grid gap-1.5">
				<Label htmlFor={reasonId}>
					{germanCopy("Reason (optional)", "Grund (optional)")}
				</Label>
				<Textarea
					id={reasonId}
					maxLength={REASON_MAX}
					onChange={(event) => setReason(event.target.value)}
					placeholder={germanCopy(
						"For example: wrong price, ask Maya first",
						"Zum Beispiel: falscher Preis, zuerst Maya fragen",
					)}
					value={reason}
				/>
				<p className="m-0 text-kumo-subtle type-tedix-label">
					{germanCopy(
						"Saved with the request in History.",
						"Wird zusammen mit der Anfrage im Verlauf gespeichert.",
					)}
				</p>
			</div>
		</ConfirmDialog>
	);
}
