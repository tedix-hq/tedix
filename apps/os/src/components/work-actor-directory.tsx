import { useQuery } from "@tanstack/react-query";
import { useMemo, type ReactNode } from "react";
import {
	WorkActorDirectoryContext,
	WorkActorOwnerContext,
} from "@/components/work-actor-avatar";
import type { ActorProfile } from "@/lib/work-actor";
import { PersonalAgentIdentitySchema } from "@tedix/api-contract/schemas/os-work-actor";
import {
	membersListQueryOptions,
	operationalContextQueryOptions,
	userProfileQueryOptions,
	workExternalPrincipalsQueryOptions,
} from "@/lib/query-options/admin";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { workExternalAgentName } from "@/lib/work-display";

export function WorkActorDirectory({ children }: { children: ReactNode }) {
	const context = useQuery(operationalContextQueryOptions());
	const organizationId = context.data?.organization.id;
	const authority = context.data?.authority;
	const canReadMembers = authority?.permissions.includes("team:read") === true;
	// External principal names use the governance endpoint, not team membership.
	const canReadPrincipals =
		authority?.role === "owner" ||
		authority?.role === "admin" ||
		authority?.permissions.includes("platform:admin") === true;
	const profile = useQuery(userProfileQueryOptions());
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
		enabled: Boolean(organizationId) && canReadMembers,
		retry: false,
	});
	const external = useQuery({
		...workExternalPrincipalsQueryOptions(organizationId ?? ""),
		enabled: Boolean(organizationId) && canReadPrincipals,
		retry: false,
	});
	// A disabled query can still return data cached before a role change.
	const visibleMembers = canReadMembers ? members.data?.data : undefined;
	const visiblePrincipals = canReadPrincipals ? external.data : undefined;
	const directory = useMemo(() => {
		const rows = new Map<string, ActorProfile>();
		for (const tedi of tedis.data?.data ?? [])
			rows.set(`tedi:${tedi.id}`, {
				name: tedi.displayName || tedi.name,
				image: tedi.avatar,
			});
		for (const member of visibleMembers ?? []) {
			const memberProfile = {
				name: member.name || member.email,
				image: member.avatarUrl,
			};
			if (member.descopeUserId)
				rows.set(`user:${member.descopeUserId}`, memberProfile);
			if (member.userId) rows.set(`user:${member.userId}`, memberProfile);
		}
		if (profile.data)
			rows.set(`user:${profile.data.id}`, {
				name: profile.data.name || profile.data.email,
				image:
					profile.data.avatarUrl ?? rows.get(`user:${profile.data.id}`)?.image,
			});
		for (const member of visibleMembers ?? []) {
			if (member.kind !== "browser_agent" || !member.userId) continue;
			rows.set(`external_agent:${member.userId}`, {
				name: member.name || member.email,
				image: member.avatarUrl,
				browserAgent: true,
				for: rows.get(`user:${member.representedUserId}`) ?? {
					name: member.representedUserName || "team member",
				},
			});
		}
		for (const principal of visiblePrincipals ?? []) {
			const identity = PersonalAgentIdentitySchema.safeParse(
				principal.metadata?.personalAgent,
			);
			rows.set(`external_agent:${principal.id}`, {
				name: workExternalAgentName(principal),
				image: identity.success ? identity.data.imageUrl : undefined,
				personalAgent: identity.success,
				for: identity.success
					? (rows.get(`user:${identity.data.representedUserId}`) ?? {
							name: "team member",
						})
					: principal.credentialBindingType === "owner_user"
						? rows.get(`user:${principal.credentialBindingId}`)
						: principal.createdByType === "user"
							? rows.get(`user:${principal.createdById}`)
							: undefined,
			});
		}
		return rows;
	}, [tedis.data, visibleMembers, visiblePrincipals, profile.data]);
	return (
		<WorkActorDirectoryContext.Provider value={directory}>
			<WorkActorOwnerContext.Provider value={profile.data?.id}>
				{children}
			</WorkActorOwnerContext.Provider>
		</WorkActorDirectoryContext.Provider>
	);
}
