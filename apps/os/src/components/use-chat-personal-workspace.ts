import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const PERSONAL_INPUT = { input: { create: false, defaultChats: true } };

/**
 * The person's private Chats workspace. A fresh chat with no workspace in the
 * URL creates it on first use.
 */
export function useChatPersonalWorkspace({
	needsFreshChat,
	enabled = true,
}: {
	needsFreshChat: boolean;
	/** False reads nothing yet; `openPrivateWorkspace` still works. */
	enabled?: boolean;
}) {
	const queryClient = useQueryClient();
	const personal = useQuery({
		...osQuery.osWorkspaces.workspaces.personal.queryOptions(PERSONAL_INPUT),
		staleTime: Number.POSITIVE_INFINITY,
		enabled,
	});
	const workspace = personal.data?.workspace ?? null;
	const personalWorkspace = useMemo(
		() =>
			workspace && /^Chats · [0-9a-f]{8}$/.test(workspace.name)
				? { ...workspace, name: "Chats" }
				: workspace,
		[workspace],
	);
	const ensurePersonal = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.workspaces.personal({
				create: true,
				defaultChats: true,
			}),
		onSuccess: (data) => {
			queryClient.setQueryData(
				osQuery.osWorkspaces.workspaces.personal.queryKey(PERSONAL_INPUT),
				data,
			);
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspaces(),
			});
		},
	});
	const needsPersonal =
		needsFreshChat && personal.isSuccess && !personalWorkspace;
	const ensure = ensurePersonal.mutate;
	const ensureIdle = ensurePersonal.isIdle;
	useEffect(() => {
		if (needsPersonal && ensureIdle) ensure();
	}, [needsPersonal, ensureIdle, ensure]);
	const openPrivateWorkspace = ensurePersonal.isPending
		? undefined
		: async () => {
				const workspace =
					personalWorkspace ?? (await ensurePersonal.mutateAsync()).workspace;
				if (
					!workspace ||
					workspace.visibility !== "private" ||
					!workspace.ownerUserId
				)
					throw new Error("A private Chats workspace is required.");
				return { id: workspace.id, ownerUserId: workspace.ownerUserId };
			};
	return { personal, personalWorkspace, ensurePersonal, openPrivateWorkspace };
}
