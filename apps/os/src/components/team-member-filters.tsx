import type {
	MemberRole,
	MemberStatus,
} from "@tedix/api-contract/schemas/organization";
import { roleLabel } from "@/components/team-member-cells";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { MEMBER_ROLE_FILTERS, MEMBER_STATUS_FILTERS } from "@/lib/team-tabs";

export type MemberFilters = {
	role?: MemberRole;
	status?: MemberStatus;
	/** The search a link starts with; typing does not change the link. */
	q?: string;
};

const STATUS_FILTER_LABELS: Record<MemberStatus, string> = {
	active: "Active",
	invited: "Invited",
	deactivated: "Deactivated",
};
const ALL = "all";

export function TeamMemberFilters({
	search,
	onSearchChange,
	filters,
	onFiltersChange,
}: {
	search: string;
	onSearchChange: (search: string) => void;
	filters: MemberFilters;
	onFiltersChange: (filters: MemberFilters) => void;
}) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			<SearchInput
				aria-label="Search members"
				placeholder="Search by name or email"
				maxLength={200}
				containerClassName="w-full sm:w-64"
				value={search}
				onChange={(event) => onSearchChange(event.target.value)}
			/>
			<Select
				value={filters.role ?? ALL}
				onValueChange={(value) =>
					onFiltersChange({
						...filters,
						role: !value || value === ALL ? undefined : (value as MemberRole),
					})
				}
			>
				<SelectTrigger aria-label="Filter by role" className="w-32" size="sm">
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
				<SelectTrigger aria-label="Filter by status" className="w-36" size="sm">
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
	);
}
