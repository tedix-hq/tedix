import type {
	MemberRole,
	MemberStatus,
} from "@tedix/api-contract/schemas/organization";
import { roleLabel } from "@/components/team-member-cells";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { MEMBER_ROLE_FILTERS, MEMBER_STATUS_FILTERS } from "@/lib/team-tabs";
import { Text } from "@/components/kumo/text";

export type MemberFilters = { role?: MemberRole; status?: MemberStatus };

const STATUS_FILTER_LABELS: Record<MemberStatus, string> = {
	active: "Active",
	invited: "Invited",
	deactivated: "Deactivated",
};
const ALL = "all";

export function TeamMemberFilters({
	filters,
	noMatches,
	onFiltersChange,
}: {
	filters: MemberFilters;
	noMatches: boolean;
	onFiltersChange: (filters: MemberFilters) => void;
}) {
	return (
		<>
			<div className="mb-3 flex flex-wrap items-center gap-2">
				<Select
					value={filters.role ?? ALL}
					onValueChange={(value) =>
						onFiltersChange({
							...filters,
							role: !value || value === ALL ? undefined : (value as MemberRole),
						})
					}
				>
					<SelectTrigger aria-label="Filter by role" className="w-40" size="sm">
						<SelectValue>
							{filters.role ? roleLabel(filters.role) : "All roles"}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={ALL}>All roles</SelectItem>
						{MEMBER_ROLE_FILTERS.map((role) => (
							<SelectItem key={role} value={role}>
								{roleLabel(role)}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Select
					value={filters.status ?? ALL}
					onValueChange={(value) =>
						onFiltersChange({
							...filters,
							status:
								!value || value === ALL ? undefined : (value as MemberStatus),
						})
					}
				>
					<SelectTrigger
						aria-label="Filter by status"
						className="w-40"
						size="sm"
					>
						<SelectValue>
							{filters.status
								? STATUS_FILTER_LABELS[filters.status]
								: "All statuses"}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={ALL}>All statuses</SelectItem>
						{MEMBER_STATUS_FILTERS.map((status) => (
							<SelectItem key={status} value={status}>
								{STATUS_FILTER_LABELS[status]}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			{noMatches ? (
				<div className="flex flex-col items-center gap-3 py-8 text-center">
					<Text role="body" tone="secondary">
						No members match these filters
					</Text>
					<Button
						onClick={() => onFiltersChange({})}
						size="sm"
						variant="secondary"
					>
						Clear filters
					</Button>
				</div>
			) : null}
		</>
	);
}
