import { Trash } from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { TediAppAssignmentRole } from "@tedix/api-contract/schemas/tedi-app-assignments";
import { useState } from "react";
import type * as z from "zod";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { ListSkeleton } from "@/components/list-skeleton";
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
import { toast } from "@/components/kumo/toast";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	installedAppsQueryOptions,
	tediAppAssignmentsQueryOptions,
} from "@/lib/query-options/apps";
import { SettingsRecordRow } from "./settings-record-row";
import { APP_ACCESS_LABELS } from "./app-tedi-assignment-row";
import { AppAssignmentForm } from "./tedi-app-assignment-form";
import { useTediSettingsRemoval } from "./tedi-settings-removal";
import { didSave } from "./tedi-settings-update";
import type { appAssignmentSchema } from "./tedi-settings-validation";

function assignmentOutcomeMessage(
	action: string,
	result: { aihClientSync: { status: string } },
) {
	if (result.aihClientSync.status === "skipped") {
		toast.warning(
			`${action}. This app has no tool access set up yet, so the tedi cannot use its tools.`,
		);
		return;
	}
	toast.success(action);
}

function useTediAppAssignments(tediId: string) {
	const queryClient = useQueryClient();
	const createAssignment = useMutation({
		mutationFn: (value: z.output<typeof appAssignmentSchema>) =>
			osApi.tediAppAssignments.create({
				tediId,
				appId: value.appId,
				role: value.role,
			}),
		onSuccess: async (result) => {
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.tediAppAssignments(),
			});
			assignmentOutcomeMessage("App assigned", result);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not assign the app. Try again.")),
	});

	const updateAssignmentRole = useMutation({
		mutationFn: (input: {
			assignmentId: string;
			role: TediAppAssignmentRole;
		}) => osApi.tediAppAssignments.updateRole(input),
		onSuccess: async (result) => {
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.tediAppAssignments(),
			});
			assignmentOutcomeMessage("App access changed", result);
		},
		onError: (error) =>
			toast.error(
				errorMessage(error, "Could not change the app access. Try again."),
			),
	});

	const deleteAssignment = useMutation({
		mutationFn: (assignmentId: string) =>
			osApi.tediAppAssignments.delete({ assignmentId }),
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.tediAppAssignments(),
			});
			toast.success("App unassigned");
		},
		onError: (error) =>
			toast.error(
				errorMessage(error, "Could not unassign the app. Try again."),
			),
	});

	return { createAssignment, updateAssignmentRole, deleteAssignment };
}

export function TediAppAssignmentSettings({
	tediId,
	canManage,
}: {
	tediId: string;
	canManage: boolean;
}) {
	const [assignmentFormOpen, setAssignmentFormOpen] = useState(false);
	const assignments = useQuery(tediAppAssignmentsQueryOptions(tediId));
	const apps = useInfiniteQuery(installedAppsQueryOptions());
	useLoadRemainingPages(apps);
	const installedApps = apps.data?.pages.flatMap((page) => page.data) ?? [];
	const { createAssignment, updateAssignmentRole, deleteAssignment } =
		useTediAppAssignments(tediId);
	const { target, askRemoval, dialogProps } =
		useTediSettingsRemoval(deleteAssignment);
	const assignedAppIds = new Set(
		(assignments.data?.data ?? []).map((assignment) => assignment.appId),
	);
	const appNames = new Map(installedApps.map((app) => [app.id, app.name]));

	return (
		<SettingsSection heading="Apps it can use">
			<ResponsiveFormSurface
				title="Assign app"
				description="Choose an app and what this tedi may do with it."
				mobileOpen={assignmentFormOpen}
				onMobileOpenChange={setAssignmentFormOpen}
			>
				<AppAssignmentForm
					apps={installedApps.filter((app) => !assignedAppIds.has(app.id))}
					disabled={!canManage || createAssignment.isPending}
					onSave={(value) => didSave(createAssignment.mutateAsync(value))}
				/>
			</ResponsiveFormSurface>
			{assignments.isError ? (
				<LoadError
					error={assignments.error}
					onRetry={() => void assignments.refetch()}
					retrying={assignments.isFetching}
				/>
			) : !assignments.data ? (
				<ListSkeleton rows={2} />
			) : assignments.data.data.length === 0 ? (
				<Empty appearance="quiet" aria-live="polite">
					<EmptyHeader>
						<EmptyTitle>No apps assigned.</EmptyTitle>
						<EmptyDescription>
							Assign an app above to give this tedi access to it.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : (
				<Collection aria-label="App assignments">
					{assignments.data.data.map((assignment) => {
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
										<Collapsible>
											<CollapsibleDefaultTrigger>
												Advanced
											</CollapsibleDefaultTrigger>
											<CollapsibleDefaultContent>
												<CopyableId value={assignment.appId} label="app ID" />
											</CollapsibleDefaultContent>
										</Collapsible>
									) : undefined
								}
								trailing={
									<div className="flex items-center gap-2">
										<Select
											value={assignment.role}
											items={APP_ACCESS_LABELS}
											disabled={!canManage || updateAssignmentRole.isPending}
											onValueChange={(value) =>
												value &&
												updateAssignmentRole.mutate({
													assignmentId: assignment.id,
													role: value as TediAppAssignmentRole,
												})
											}
										>
											<SelectTrigger
												className="w-44"
												aria-label="What this tedi may do with the app"
											>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="operator">
													{APP_ACCESS_LABELS.operator}
												</SelectItem>
												<SelectItem value="observer">
													{APP_ACCESS_LABELS.observer}
												</SelectItem>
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
													name: appName || "this app",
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
			)}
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
