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
						Allow automatic access to {name ?? "this provider"}?
					</AlertDialogTitle>
					<AlertDialogDescription>
						Computers running coding tasks can use {name ?? "this provider"}{" "}
						without asking each time. They receive temporary credentials only
						for enabled models within the provider’s monthly spending limit. You
						can turn this off in the provider menu.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
					<AlertDialogAction size="sm" disabled={busy} onClick={onConfirm}>
						Allow automatic access
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
