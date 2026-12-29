import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	WORKSPACE_MUTE_CHOICES,
	workspaceMuteUntil,
} from "@/lib/workspace-mute";

/** Asks how long to mute a workspace for. */
export function WorkspaceMuteDialog({
	workspaceName,
	open,
	onOpenChange,
	onChoose,
}: {
	workspaceName: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The end of the mute as an ISO time; null for no end. */
	onChoose: (until: string | null) => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Mute {workspaceName}</DialogTitle>
					<DialogDescription>
						Workspace updates are paused while it is muted. Approval requests
						and changes to files you follow still appear in Inbox.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-1" role="group" aria-label="Mute for">
					{WORKSPACE_MUTE_CHOICES.map((choice) => (
						<Button
							key={choice.id}
							className="justify-start"
							variant="ghost"
							onClick={() => {
								onChoose(workspaceMuteUntil(choice.id, new Date()));
								onOpenChange(false);
							}}
						>
							{choice.label}
						</Button>
					))}
				</div>
				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						Cancel
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
