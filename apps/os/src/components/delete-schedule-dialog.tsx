import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";

export function DeleteScheduleDialog<T extends { name: string }>({
	schedule,
	changing,
	error,
	onClose,
	onDelete,
}: {
	schedule: T | null;
	changing: boolean;
	error: string | null;
	onClose: () => void;
	onDelete: (schedule: T) => void;
}) {
	return (
		<Dialog
			open={schedule !== null}
			onOpenChange={(open) => {
				if (!open && !changing) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Delete this schedule?</DialogTitle>
					<DialogDescription>
						{schedule?.name} will no longer run on this schedule.
					</DialogDescription>
				</DialogHeader>
				{error !== null ? (
					<Alert variant="warning">
						<AlertDescription>{error}</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					<Button variant="secondary" disabled={changing} onClick={onClose}>
						Keep schedule
					</Button>
					<Button
						variant="destructive"
						disabled={changing}
						onClick={() => {
							if (schedule) onDelete(schedule);
						}}
					>
						Delete schedule
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
