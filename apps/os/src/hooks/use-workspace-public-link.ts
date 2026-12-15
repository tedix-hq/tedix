import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { shareStatus } from "@/components/share-status";
import { workspaceGuestLimitsText } from "@/components/share-links-panel";
import { osApi } from "@/lib/api";
import { osSharesQueryOptions } from "@/lib/query-options/workspaces";

/**
 * The no-sign-in link: anyone holding it can view the workspace's
 * documents, sheets, slides and apps, read-only, without a Tedix account.
 * Turning it off revokes every active public link.
 */
export function useWorkspacePublicLink(
	workspaceId: string,
	callbacks: { onMutate: () => void; onEnabledChange: () => void },
) {
	const queryClient = useQueryClient();
	const publicQuery = osSharesQueryOptions({
		resourceType: "workspace",
		resourceId: workspaceId,
	});
	const publicShares = useQuery(publicQuery);
	const activePublic = (publicShares.data?.items ?? []).filter(
		(share) => shareStatus(share) === "active",
	);
	// The no-sign-in link has a permanent address, shown whenever it is on.
	const publicUrl = activePublic[0]?.url ?? null;
	// What that link leaves out: files with connected data, apps that need sign-in.
	const publicLimits = publicShares.data?.guestLimits
		? workspaceGuestLimitsText(publicShares.data.guestLimits)
		: null;
	const publicToggle = useMutation({
		mutationFn: async (on: boolean) => {
			if (on) {
				await osApi.osShares.shares.create({
					resourceType: "workspace",
					resourceId: workspaceId,
					role: "use",
					access: "anyone_with_link",
					revisionMode: "living",
				});
				return;
			}
			for (const share of activePublic)
				await osApi.osShares.shares.revoke({ shareId: share.id });
		},
		onMutate: callbacks.onMutate,
		onSuccess: () => {
			callbacks.onEnabledChange();
			void queryClient.invalidateQueries({ queryKey: publicQuery.queryKey });
		},
	});
	return { publicShares, activePublic, publicUrl, publicLimits, publicToggle };
}
