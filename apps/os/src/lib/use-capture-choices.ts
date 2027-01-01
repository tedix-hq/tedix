import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { activeMemberOptions } from "@/components/work-form-pickers";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { memberDirectoryQueryOptions } from "./query-options/admin";
import { activeWorkspacesQueryOptions } from "./query-options/workspaces";
import { useOsOperationalContext } from "./use-os-preferences";

/**
 * The workspaces a photo task can go to, and for owners and admins the people
 * who can own it. Kept in memory for as long as it is watched, offline too.
 */
export function useCaptureChoices(enabled: boolean) {
	const { authority, organization } = useOsOperationalContext().data ?? {};
	const canAssign =
		!!organization?.id &&
		authority?.authType === "user" &&
		(authority.role === "owner" || authority.role === "admin");
	// Adding a task takes build access, so only those workspaces are offered.
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(undefined, true),
		enabled,
	});
	const members = useInfiniteQuery({
		...memberDirectoryQueryOptions(organization?.id ?? "", "active"),
		enabled: enabled && canAssign,
	});
	useLoadRemainingPages({
		...members,
		hasNextPage: enabled && canAssign && members.hasNextPage,
	});
	const people = useMemo(
		() =>
			activeMemberOptions(
				members.data?.pages.flatMap((page) =>
					page.data.filter((member) => !member.kind || member.kind === "human"),
				) ?? [],
			).map(({ value, label }) => ({ id: value, name: label })),
		[members.data],
	);
	return { canAssign, people, workspaces: workspaces.data?.items ?? [] };
}
