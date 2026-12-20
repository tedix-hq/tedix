import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { TediAppAssignmentRole } from "@tedix/api-contract/schemas/tedi-app-assignments";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { tediAppAssignmentsByAppQueryOptions } from "@/lib/query-options/apps";

export function useAppTediAssignmentRowMutations(appId: string) {
	const queryClient = useQueryClient();
	const listKey = tediAppAssignmentsByAppQueryOptions(appId).queryKey;

	const deleteAssignment = useMutation({
		mutationFn: (input: { assignmentId: string }) =>
			osApi.tediAppAssignments.delete(input),
		onMutate: async (vars) => {
			await queryClient.cancelQueries({
				queryKey: osQueryKeys.appTediAssignments(),
			});
			const previous = queryClient.getQueryData(listKey);
			queryClient.setQueryData(listKey, (old) =>
				old
					? {
							...old,
							data: old.data.filter((row) => row.id !== vars.assignmentId),
						}
					: old,
			);
			return { previous };
		},
		onError: (_error, _vars, context) => {
			if (context?.previous) {
				queryClient.setQueryData(listKey, context.previous);
			}
			toast.error("Failed to unassign tedi");
		},
		onSettled: () => {
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.appTediAssignments(),
			});
		},
		onSuccess: () => {
			toast.success("Tedi unassigned from app");
		},
	});

	const updateRole = useMutation({
		mutationFn: (input: {
			assignmentId: string;
			role: TediAppAssignmentRole;
		}) => osApi.tediAppAssignments.updateRole(input),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.appTediAssignments(),
			});
			toast.success("Assignment role updated");
		},
		onError: (error) => {
			toast.error(
				errorMessage(error, "The assignment role could not be updated."),
			);
		},
	});

	return { deleteAssignment, updateRole };
}
