import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";

export function useDuplicateOutput(onDuplicated?: (copy: OsOutput) => void) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ id }: Pick<OsOutput, "id" | "title">) =>
			osApi.osWorkspaces.outputs.duplicate({ outputId: id }),
		onSuccess: async ({ output }) => {
			toast.success(`Created “${output.title}”`);
			onDuplicated?.(output);
			await refreshWorkspaceItems(queryClient);
		},
		onError: (error, file) =>
			toast.error(`“${file.title}” was not duplicated`, {
				description: fileActionRefusal(error, "duplicate this file"),
			}),
	});
}
