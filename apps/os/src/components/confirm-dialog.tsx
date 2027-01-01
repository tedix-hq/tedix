import { useRef, type ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/kumo/alert-dialog";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import { errorMessage } from "@/lib/orpc-error";

interface ConfirmDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode;
	description: ReactNode;
	confirmLabel: string;
	pendingLabel: string;
	/** Replaces the confirm label while an error is shown. */
	retryLabel?: string;
	cancelLabel?: string;
	destructive?: boolean;
	isPending: boolean;
	confirmDisabled?: boolean;
	/** Shown inside the dialog: the page behind it is covered. */
	error?: unknown;
	onConfirm: () => void;
	/** Associates the footer action with a form in the dialog body. */
	form?: string;
	children?: ReactNode;
}

/**
 * The one confirmation pattern: an explicit choice that stays open until the
 * write settles, shows progress on the confirm button, and keeps a failure on
 * screen with a retry. The caller closes it on success.
 */
export function ConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	pendingLabel,
	retryLabel,
	cancelLabel = "Cancel",
	destructive = false,
	isPending,
	confirmDisabled = false,
	error,
	onConfirm,
	form,
	children,
}: ConfirmDialogProps) {
	// A dialog that was never opened renders nothing, so every card or row that
	// carries one mounts faster. Once opened it stays mounted for its exit motion.
	const opened = useRef(false);
	if (open) opened.current = true;
	if (!opened.current) return null;
	return (
		<AlertDialog
			open={open}
			onOpenChange={(next) => !isPending && onOpenChange(next)}
		>
			<AlertDialogContent size="sm">
				<AlertDialogHeader>
					<AlertDialogTitle>{title}</AlertDialogTitle>
					<AlertDialogDescription>{description}</AlertDialogDescription>
				</AlertDialogHeader>
				{children}
				{error != null && !isPending && (
					<Alert variant="destructive" data-confirm-error>
						<AlertDescription>{errorMessage(error)}</AlertDescription>
					</Alert>
				)}
				<AlertDialogFooter>
					<AlertDialogCancel disabled={isPending}>
						{cancelLabel}
					</AlertDialogCancel>
					<Button
						form={form}
						type={form ? "submit" : "button"}
						variant={destructive ? "destructive" : "default"}
						icon={isPending ? <Loader aria-hidden size={14} /> : undefined}
						disabled={confirmDisabled}
						aria-disabled={isPending || undefined}
						aria-busy={isPending || undefined}
						className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
						onClick={(event) => {
							event.preventDefault();
							// Keep focus on the confirmation during the save and on failure.
							if (!isPending) onConfirm();
						}}
					>
						{isPending
							? pendingLabel
							: error != null && retryLabel
								? retryLabel
								: confirmLabel}
					</Button>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
