/** Shown once after a key is created or rotated; the raw key is never kept. */

import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Separator } from "@/components/kumo/separator";
import { Text } from "@/components/kumo/text";

export function RawKeyDialog({
	rawKey,
	name,
	onClose,
}: {
	rawKey: string;
	name: string;
	onClose: () => void;
}) {
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>API key created</DialogTitle>
					<DialogDescription>
						Copy your key now — it won't be shown again.
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-3">
					<Text weight="medium">{name}</Text>
					<ClipboardText text={rawKey} masked />
				</div>

				<Separator />

				<Text role="label" tone="secondary">
					Store this key in a secure location. You will not be able to see it
					again after closing this dialog.
				</Text>

				<DialogFooter>
					<Button onClick={onClose}>Done</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
