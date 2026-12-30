import { ArrowCounterClockwise } from "@phosphor-icons/react";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/kumo/alert-dialog";
import { Button } from "@/components/kumo/button";

export function RunRetryDialog({
	restartId,
	pending,
	onRetry,
}: {
	restartId: string | undefined;
	pending: boolean;
	onRetry: (restartId: string) => void;
}) {
	return (
		<AlertDialog>
			<AlertDialogTrigger
				render={
					<Button
						variant="outline"
						icon={<ArrowCounterClockwise size={15} />}
						disabled={restartId === undefined || pending}
						title={
							restartId !== undefined
								? "Run it again"
								: "This run cannot be retried"
						}
					/>
				}
			>
				Run again
			</AlertDialogTrigger>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>Retry this failed run?</AlertDialogTitle>
					<AlertDialogDescription>
						It starts again from the first step with the same values, so it can
						repeat changes the failed run already made.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel>Keep failed</AlertDialogCancel>
					<AlertDialogAction
						onClick={() => restartId !== undefined && onRetry(restartId)}
					>
						Retry run
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}

export function RunCancelDialog({
	open,
	onOpenChange,
	onCancelRun,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCancelRun: () => void;
}) {
	return (
		<AlertDialog open={open} onOpenChange={onOpenChange}>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>Cancel this run?</AlertDialogTitle>
					<AlertDialogDescription>
						It stops as soon as it can. Changes it already made stay.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel>Keep running</AlertDialogCancel>
					<AlertDialogAction variant="destructive" onClick={onCancelRun}>
						Cancel run
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
