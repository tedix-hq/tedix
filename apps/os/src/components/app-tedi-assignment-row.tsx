import { Trash } from "@phosphor-icons/react";
import type {
	TediAppAssignment,
	TediAppAssignmentRole,
} from "@tedix/api-contract/schemas/tedi-app-assignments";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { CopyableId } from "@/components/kumo/page-shell";
import { TableCell, TableRow } from "@/components/kumo/table";
import { absoluteDate } from "@/lib/time";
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";

function parseAssignmentRole(value: string | null): TediAppAssignmentRole {
	return value === "observer" ? "observer" : "operator";
}

/** What a tedi may do with an app it is assigned to. */
export const APP_ACCESS_LABELS = {
	operator: "View and change",
	observer: "View only",
};

export function AppTediAssignmentRow({
	assignment,
	tediName,
	assignmentsUnavailable,
	updatingRole,
	deletingAssignment,
	onUpdateRole,
	onDeleteAssignment,
}: {
	assignment: TediAppAssignment;
	tediName: string | undefined;
	assignmentsUnavailable: boolean;
	updatingRole: boolean;
	deletingAssignment: boolean;
	onUpdateRole: (input: {
		assignmentId: string;
		role: TediAppAssignmentRole;
	}) => void;
	onDeleteAssignment: (input: { assignmentId: string }) => void;
}) {
	return (
		<TableRow>
			<TableCell className="font-medium">
				{tediName || (
					<div className="grid justify-items-start">
						<span>Tedi name not listed</span>
						<CopyableId value={assignment.tediId} label="tedi ID" />
					</div>
				)}
			</TableCell>
			<TableCell>
				<Select
					value={assignment.role}
					items={APP_ACCESS_LABELS}
					onValueChange={(role) =>
						onUpdateRole({
							assignmentId: assignment.id,
							role: parseAssignmentRole(role),
						})
					}
					disabled={assignmentsUnavailable || updatingRole}
				>
					<SelectTrigger
						aria-label={`What ${tediName} may do with this app`}
						className="w-44"
						size="sm"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="operator">
							<Badge variant="primary">{APP_ACCESS_LABELS.operator}</Badge>
						</SelectItem>
						<SelectItem value="observer">
							<Badge variant="secondary">{APP_ACCESS_LABELS.observer}</Badge>
						</SelectItem>
					</SelectContent>
				</Select>
			</TableCell>
			<TableCell className="text-kumo-subtle">
				{absoluteDate(assignment.createdAt)}
			</TableCell>
			<TableCell className="text-right">
				<AlertDialog>
					<AlertDialogTrigger
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={`Unassign ${tediName}`}
								disabled={assignmentsUnavailable || deletingAssignment}
								icon={<Trash size={16} className="text-kumo-danger" />}
							/>
						}
					/>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>Unassign this tedi?</AlertDialogTitle>
							<AlertDialogDescription>
								{tediName} will lose access to this app.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction
								variant="destructive"
								disabled={deletingAssignment}
								onClick={() =>
									onDeleteAssignment({
										assignmentId: assignment.id,
									})
								}
							>
								Unassign tedi
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</TableCell>
		</TableRow>
	);
}
