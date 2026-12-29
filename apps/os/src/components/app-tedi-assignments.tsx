/**
 * Assigned tedis for an app, with assign/unassign/role controls. Reads sit on the generated
 * `tediAppAssignments.listByApp` and shared tedi-roster entries; unassignment
 * is optimistic on the exact generated key. The server's `AUTHZ.tedisRead`
 * guard admits any member here, so no extra client gate is mirrored.
 */

import { useCanManageTedis } from "@/lib/tedi-permissions";
import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { TediAppAssignmentRole } from "@tedix/api-contract/schemas/tedi-app-assignments";
import { Plus } from "@phosphor-icons/react";
import { useState } from "react";
import * as z from "zod";
import { FormSelect } from "@/components/forms/form-select";
import { toast } from "@/components/kumo/toast";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty, EmptyDescription } from "@/components/kumo/empty";
import { AppTabHeader } from "@/components/app-detail-tab-shared";
import { PageSection } from "@/components/kumo/page";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SelectItem } from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import {
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	TEDI_ROSTER_LIMIT,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import { tediAppAssignmentsByAppQueryOptions } from "@/lib/query-options/apps";
import { useOsFormattingPreferences } from "@/lib/format";

import {
	AppTediAssignmentRow,
	APP_ACCESS_LABELS,
} from "@/components/app-tedi-assignment-row";
import { useAppTediAssignmentRowMutations } from "@/components/app-tedi-assignment-row-mutations";

const assignmentSchema = z.object({
	tediId: z.uuid("Select a tedi."),
	role: z.enum(["operator", "observer"]),
});

export function AppTediAssignments({ appId }: { appId: string }) {
	useOsFormattingPreferences();
	const queryClient = useQueryClient();
	const [assignDialogOpen, setAssignDialogOpen] = useState(false);

	const {
		data: assignmentsData,
		isLoading: assignmentsLoading,
		isPlaceholderData: assignmentsStale,
		error: assignmentsError,
		refetch: refetchAssignments,
		isFetching: assignmentsFetching,
	} = useQuery({
		...tediAppAssignmentsByAppQueryOptions(appId),
		staleTime: 30_000,
		enabled: appId.length > 0,
		placeholderData: keepPreviousData,
	});

	const {
		data: tedisData,
		isLoading: tedisLoading,
		error: tedisError,
		refetch: refetchTedis,
		isFetching: tedisFetching,
	} = useQuery({
		...tediRosterQueryOptions(TEDI_ROSTER_LIMIT),
		staleTime: 60_000,
	});

	const createAssignment = useMutation({
		mutationFn: (input: {
			appId: string;
			tediId: string;
			role: TediAppAssignmentRole;
		}) => osApi.tediAppAssignments.create(input),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.appTediAssignments(),
			});
			setAssignDialogOpen(false);
			assignmentForm.reset();
			toast.success("Tedi assigned to app");
		},
		onError: (error) => {
			toast.error(errorMessage(error, "The tedi could not be assigned."));
		},
	});
	const assignmentForm = useZodForm({
		schema: assignmentSchema,
		defaultValues: { tediId: "", role: "operator" },
		onSubmit: ({ value }) => createAssignment.mutate({ appId, ...value }),
	});

	const canManage = useCanManageTedis();
	const { deleteAssignment, updateRole } =
		useAppTediAssignmentRowMutations(appId);

	const assignments = assignmentsData?.data ?? [];
	const allTedis = tedisData?.data ?? [];

	// Filter out already-assigned tedis from the dropdown
	const assignedTediIds = new Set(assignments.map((a) => a.tediId));
	const availableTedis = allTedis.filter(
		(tedi) => !assignedTediIds.has(tedi.id),
	);
	const assignmentsUnavailable =
		assignmentsLoading || assignmentsStale || Boolean(assignmentsError);

	const tediNameMap = new Map(allTedis.map((tedi) => [tedi.id, tedi.name]));

	const assignDialog = (
		<Dialog open={assignDialogOpen} onOpenChange={setAssignDialogOpen}>
			{canManage && (
				<DialogTrigger
					render={
						<Button
							size="sm"
							disabled={
								assignmentsUnavailable ||
								tedisLoading ||
								Boolean(tedisError) ||
								availableTedis.length === 0
							}
							icon={<Plus size={14} />}
						/>
					}
				>
					Assign tedi
				</DialogTrigger>
			)}
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Assign tedi to app</DialogTitle>
					<DialogDescription>
						Select a tedi and role to assign to this app.
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-4 py-4"
					onSubmit={(event) => {
						event.preventDefault();
						void assignmentForm.handleSubmit();
					}}
				>
					<FormField form={assignmentForm} name="tediId" label="Tedi">
						{(field, meta) => (
							<FormSelect
								field={field}
								{...meta}
								placeholder="Select a tedi..."
								items={Object.fromEntries(
									availableTedis.map((tedi) => [tedi.id, tedi.name]),
								)}
							>
								{tedisLoading ? (
									<div className="p-2">
										<Skeleton className="h-4 w-32" />
									</div>
								) : availableTedis.length === 0 ? (
									<div className="p-2 text-kumo-subtle type-tedix-caption">
										No available tedis
									</div>
								) : (
									availableTedis.map((tedi) => (
										<SelectItem key={tedi.id} value={tedi.id}>
											{tedi.name}
										</SelectItem>
									))
								)}
							</FormSelect>
						)}
					</FormField>
					<FormField form={assignmentForm} name="role" label="Role">
						{(field, meta) => (
							<FormSelect field={field} {...meta} items={APP_ACCESS_LABELS}>
								<SelectItem value="operator">
									{APP_ACCESS_LABELS.operator}
								</SelectItem>
								<SelectItem value="observer">
									{APP_ACCESS_LABELS.observer}
								</SelectItem>
							</FormSelect>
						)}
					</FormField>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setAssignDialogOpen(false)}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={
								assignmentsUnavailable ||
								tedisLoading ||
								Boolean(tedisError) ||
								createAssignment.isPending
							}
						>
							{createAssignment.isPending ? "Assigning..." : "Assign"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);

	return (
		<PageSection>
			<AppTabHeader
				title="Assigned tedis"
				description="Tedis operating or observing this app"
				actions={assignDialog}
			/>
			<div>
				{assignmentsLoading || assignmentsStale ? (
					<div className="space-y-3">
						{[1, 2].map((row) => (
							<div key={row} className="flex items-center gap-4">
								<Skeleton className="h-4 w-32" />
								<Skeleton className="h-4 w-20" />
								<Skeleton className="h-4 w-16" />
							</div>
						))}
					</div>
				) : assignmentsError ? (
					<div className="space-y-3 py-4 text-center">
						<LoadError
							title="Assignments could not be loaded"
							error={assignmentsError}
							onRetry={() => refetchAssignments()}
							retrying={assignmentsFetching}
						/>
					</div>
				) : assignments.length === 0 ? (
					<Empty appearance="quiet">
						<EmptyDescription>
							No tedis assigned to this app yet.
						</EmptyDescription>
						{tedisError ? (
							<LoadError
								title="Available tedis could not be loaded"
								error={tedisError}
								onRetry={() => refetchTedis()}
								retrying={tedisFetching}
							/>
						) : null}
					</Empty>
				) : (
					<div className="space-y-3">
						{tedisError ? (
							<LoadError
								title="Tedi names could not be loaded"
								error={tedisError}
								onRetry={() => refetchTedis()}
								retrying={tedisFetching}
								help="Assignment IDs are shown instead. Try again in a moment."
							/>
						) : null}
						<Table scrollLabel="Tedi assignments for this app">
							<TableHeader>
								<TableRow>
									<TableHead>Tedi</TableHead>
									<TableHead className="w-32">Role</TableHead>
									<TableHead className="w-40">Assigned</TableHead>
									<TableHead className="w-20 text-right">Actions</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{assignments.map((assignment) => (
									<AppTediAssignmentRow
										key={assignment.id}
										assignment={assignment}
										tediName={tediNameMap.get(assignment.tediId)}
										assignmentsUnavailable={assignmentsUnavailable}
										updatingRole={!canManage || updateRole.isPending}
										deletingAssignment={
											!canManage || deleteAssignment.isPending
										}
										onUpdateRole={updateRole.mutate}
										onDeleteAssignment={deleteAssignment.mutate}
									/>
								))}
							</TableBody>
						</Table>
					</div>
				)}
			</div>
		</PageSection>
	);
}
