import { Trash } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { TediAppAssignmentRole } from "@tedix/api-contract/schemas/tedi-app-assignments";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { CopyableId } from "@/components/kumo/page-shell";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	appListQueryOptions,
	tediAppAssignmentsQueryOptions,
} from "@/lib/query-options/apps";
import {
	AppAssignmentForm,
	SettingsRecordRow,
	useTediAppAssignments,
} from "./tedi-settings-forms";
import { useTediSettingsRemoval } from "./tedi-settings-removal";
import { didSave } from "./tedi-settings-update";

export function TediAppAssignmentSettings({
	tediId,
	canManage,
}: {
	tediId: string;
	canManage: boolean;
}) {
	const [assignmentFormOpen, setAssignmentFormOpen] = useState(false);
	const assignments = useQuery(tediAppAssignmentsQueryOptions(tediId));
	const apps = useQuery(appListQueryOptions(100));
	const { createAssignment, updateAssignmentRole, deleteAssignment } =
		useTediAppAssignments(tediId);
	const { target, askRemoval, dialogProps } =
		useTediSettingsRemoval(deleteAssignment);
	const assignedAppIds = new Set(
		(assignments.data?.data ?? []).map((assignment) => assignment.appId),
	);
	const appNames = new Map(
		(apps.data?.data ?? []).map((app) => [app.id, app.name]),
	);

	return (
		<SettingsSection heading="App assignments">
			<ResponsiveFormSurface
				title="Assign app"
				description="Grant this tedi operator or observer access to an app."
				mobileOpen={assignmentFormOpen}
				onMobileOpenChange={setAssignmentFormOpen}
			>
				<AppAssignmentForm
					apps={(apps.data?.data ?? []).filter(
						(app) => !assignedAppIds.has(app.id),
					)}
					disabled={!canManage || createAssignment.isPending}
					onSave={(value) => didSave(createAssignment.mutateAsync(value))}
				/>
			</ResponsiveFormSurface>
			<Collection aria-label="App assignments">
				{(assignments.data?.data ?? []).map((assignment) => {
					const appName = appNames.get(assignment.appId);
					return (
						<SettingsRecordRow
							key={assignment.id}
							title={
								<Text role="body" weight="medium">
									{appName || "App name not listed"}
								</Text>
							}
							description={
								!appName ? (
									<CopyableId value={assignment.appId} label="app ID" />
								) : undefined
							}
							trailing={
								<div className="flex items-center gap-2">
									<Select
										value={assignment.role}
										items={{
											operator: "Operator",
											observer: "Observer",
										}}
										disabled={!canManage || updateAssignmentRole.isPending}
										onValueChange={(value) =>
											value &&
											updateAssignmentRole.mutate({
												assignmentId: assignment.id,
												role: value as TediAppAssignmentRole,
											})
										}
									>
										<SelectTrigger className="w-32" aria-label="Assigned role">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="operator">Operator</SelectItem>
											<SelectItem value="observer">Observer</SelectItem>
										</SelectContent>
									</Select>
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label="Unassign app"
										disabled={!canManage || deleteAssignment.isPending}
										onClick={() =>
											askRemoval({
												id: assignment.id,
												name: appName || assignment.appId,
											})
										}
										icon={<Trash className="size-4" />}
									/>
								</div>
							}
						/>
					);
				})}
			</Collection>
			<ConfirmDialog
				{...dialogProps}
				title={`Unassign ${target?.name ?? ""}?`}
				description="This tedi loses its access to the app."
				confirmLabel="Unassign app"
				pendingLabel="Unassigning…"
			/>
		</SettingsSection>
	);
}
