import type { ReactNode } from "react";
import type {
	MemberRole,
	MemberStatus,
} from "@tedix/api-contract/schemas/organization";
import { roleLabel } from "@/components/team-member-cells";
import { SearchInput } from "@/components/kumo/search-input";
import { FilterButtons } from "./status-filters";
import { formatCount } from "@/lib/format";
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
	left: "Left",
};

export function TeamMemberFilters({
	search,
	total,
	children,
	onSearchChange,
	filters,
	onFiltersChange,
}: {
	search: string;
	total?: number;
	children: ReactNode;
	onSearchChange: (search: string) => void;
	filters: MemberFilters;
	onFiltersChange: (filters: MemberFilters) => void;
}) {
	return (
		<div className="grid min-w-0 flex-1 gap-2">
			<div className="flex items-center gap-2">
				<SearchInput
					aria-label="Search members"
					placeholder="Search by name or email"
					maxLength={200}
					containerClassName="w-full sm:max-w-md"
					trailing={
						total == null ? undefined : (
							<span className="whitespace-nowrap type-tedix-label text-kumo-subtle">
								{formatCount(total)} {total === 1 ? "result" : "results"}
							</span>
						)
					}
					value={search}
					onChange={(event) => onSearchChange(event.target.value)}
				/>
				{children}
			</div>
			<FilterButtons<MemberStatus | "all">
				label="Filter by status"
				value={filters.status ?? "all"}
				options={[
					{ value: "all", label: "Any status" },
					...MEMBER_STATUS_FILTERS.map((status) => ({
						value: status,
						label: STATUS_FILTER_LABELS[status],
					})),
				]}
				onChange={(status) =>
					onFiltersChange({
						...filters,
						status: status === "all" ? undefined : status,
					})
				}
			/>
			<FilterButtons<MemberRole | "all">
				label="Filter by role"
				value={filters.role ?? "all"}
				options={[
					{ value: "all", label: "All roles" },
					...MEMBER_ROLE_FILTERS.map((role) => ({
						value: role,
						label: roleLabel(role),
					})),
				]}
				onChange={(role) =>
					onFiltersChange({
						...filters,
						role: role === "all" ? undefined : role,
					})
				}
			/>
		</div>
	);
}
