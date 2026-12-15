import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/kumo/alert-dialog";

export function CodingWorkDialog({
	open,
	onOpenChange,
	name,
	busy,
	onConfirm,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	name: string | undefined;
	busy: boolean;
	onConfirm: () => void;
}) {
	return (
		<AlertDialog open={open} onOpenChange={onOpenChange}>
			<AlertDialogContent size="sm">
				<AlertDialogHeader>
					<AlertDialogTitle>
						Use {name ?? "this provider"} for coding Work?
					</AlertDialogTitle>
					<AlertDialogDescription>
						A computer working on a Work Item routed here gets its temporary
						credential without asking you each time. The provider must stay on,
						list the model and stay under its spend limit. You can turn this off
						again from the menu.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
					<AlertDialogAction size="sm" disabled={busy} onClick={onConfirm}>
						Use for coding Work
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
