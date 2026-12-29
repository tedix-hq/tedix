import type { OsCallerAuthority } from "@tedix/api-contract/schemas/user-settings";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	membersListQueryOptions,
	workExternalPrincipalsQueryOptions,
} from "@/lib/query-options/admin";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	workExternalAgentName,
	workPrincipalTooltip,
} from "@/lib/work-display";

export function namedWorkPrincipal(
	type: string | undefined,
	id: string | null | undefined,
	names: ReadonlyMap<string, string>,
) {
	return workPrincipalTooltip(type ?? "recipient", id, names);
}

/** The server names external agents to owners and admins only. */
export function mayNameExternalAgents(
	authority: OsCallerAuthority | undefined,
): boolean {
	return (
		authority?.role === "owner" ||
		authority?.role === "admin" ||
		authority?.permissions?.includes("platform:admin") === true
	);
}

export function useWorkPrincipalDirectory(organizationId?: string) {
	const canReadPrincipals = mayNameExternalAgents(
		useOsOperationalContext().data?.authority,
	);
	const tedis = useQuery({
		...tediRosterQueryOptions(100),
		enabled: Boolean(organizationId),
		retry: false,
	});
	const members = useQuery({
		...membersListQueryOptions({
			organizationId: organizationId ?? "",
			limit: 100,
			offset: 0,
		}),
		enabled: Boolean(organizationId),
		retry: false,
	});
	const external = useQuery({
		...workExternalPrincipalsQueryOptions(organizationId ?? ""),
		enabled: Boolean(organizationId) && canReadPrincipals,
		retry: false,
	});
	const names = useMemo(() => {
		const names = new Map<string, string>();
		for (const tedi of tedis.data?.data ?? [])
			names.set(`tedi:${tedi.id}`, tedi.displayName || tedi.name);
		for (const member of members.data?.data ?? []) {
			if (member.descopeUserId)
				names.set(`user:${member.descopeUserId}`, member.name || member.email);
			if (member.userId)
				names.set(`user:${member.userId}`, member.name || member.email);
			if (member.kind === "browser_agent" && member.userId)
				names.set(
					`external_agent:${member.userId}`,
					`${member.name || member.email} (agent for ${member.representedUserName || "team member"})`,
				);
		}
		for (const principal of external.data ?? [])
			names.set(
				`external_agent:${principal.id}`,
				workExternalAgentName(principal),
			);
		return names;
	}, [tedis.data, members.data, external.data]);
	return { names, tedis, members, external };
}

export function useWorkPrincipalNames(organizationId?: string) {
	return useWorkPrincipalDirectory(organizationId).names;
}

export function useCursorPaging<T>() {
	const [cursors, setCursors] = useState<T[]>([]);
	return {
		cursor: cursors.at(-1),
		hasPrevious: cursors.length > 0,
		next(nextCursor: T) {
			setCursors((current) => [...current, nextCursor]);
		},
		previous() {
			setCursors((current) => current.slice(0, -1));
		},
		reset() {
			setCursors([]);
		},
	};
}
