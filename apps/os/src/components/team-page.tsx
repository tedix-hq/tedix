import { useContext } from "react";
import { PageShell } from "@/components/kumo/page-shell";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import type { MemberFilters } from "@/components/team-member-filters";
import { TeamMembersPanel } from "@/components/team-members";
import { TeamRolesPanel } from "@/components/team-roles";
import { TediRosterPanel } from "@/components/tedi-roster-panel";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { getOsSurface } from "@/lib/os-surfaces";
import { TEAM_TABS, type TediRosterSort, type TeamTab } from "@/lib/team-tabs";

export function TeamPage({
	tab: requestedTab = "tedis",
	page = 1,
	onTabChange,
	onPageChange,
	memberFilters,
	onMemberFiltersChange,
	inviting,
	onInviteClose,
	rosterSort,
	onRosterSortChange,
}: {
	memberFilters?: MemberFilters;
	/** The link asked for the invite dialog on the Members tab. */
	inviting?: boolean;
	onInviteClose?: () => void;
	/** Tedis tab sort from the route's search; absent keeps name order. */
	rosterSort?: { key: TediRosterSort; direction: "asc" | "desc" };
	onRosterSortChange?: (sort: {
		key: TediRosterSort;
		direction: "asc" | "desc";
	}) => void;
	onMemberFiltersChange?: (filters: MemberFilters) => void;
	/** URL-validated tab from the route's search — never component state. */
	tab?: TeamTab;
	/** 1-based roster or members page from the route's search. */
	page?: number;
	onTabChange?: (tab: TeamTab) => void;
	onPageChange?: (page: number) => void;
}) {
	const surface = getOsSurface("team");
	// A verified agent session reads only the member list and each member's
	// access, so it gets the Members tab alone.
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	const permissions = useOsOperationalContext().data?.authority.permissions;
	const canReadMembers = permissions?.includes("team:read");
	const tab = agent ? "members" : requestedTab;
	const tabs = agent
		? TEAM_TABS.filter((entry) => entry.id === "members")
		: TEAM_TABS.filter(
				(entry) =>
					entry.id !== "members" ||
					canReadMembers ||
					requestedTab === "members",
			);

	return (
		<Tabs
			className="min-h-0 flex-1"
			value={tab}
			onValueChange={(value) => {
				const next = tabs.find((entry) => entry.id === value);
				if (next) onTabChange?.(next.id);
			}}
		>
			<PageShell
				width="full"
				title={surface.label}
				description={surface.description}
				tabs={
					<TabsList aria-label="Team sections" variant="line">
						{tabs.map((entry) => (
							<TabsTrigger key={entry.id} value={entry.id}>
								{entry.label}
							</TabsTrigger>
						))}
					</TabsList>
				}
			>
				<TabsContent value={tab}>
					{tab === "members" ? (
						<TeamMembersPanel
							page={page}
							filters={memberFilters}
							onFiltersChange={(filters) => onMemberFiltersChange?.(filters)}
							onPageChange={(nextPage) => onPageChange?.(nextPage)}
							inviting={inviting}
							onInviteClose={onInviteClose}
						/>
					) : tab === "roles" ? (
						<TeamRolesPanel />
					) : (
						<TediRosterPanel
							page={page}
							onPageChange={onPageChange}
							sort={rosterSort}
							onSortChange={onRosterSortChange}
						/>
					)}
				</TabsContent>
			</PageShell>
		</Tabs>
	);
}
