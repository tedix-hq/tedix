import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Switch } from "@/components/kumo/switch";
import { ListEmpty, ListState } from "@/components/list-state";
import {
	osQuery,
	skillCatalogQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/os-query-options";
import { relativeTime } from "@/lib/time";

const DIRECTORY_LIMIT = 100;
/** An account with no recorded use for this long counts as stale. */
export const STALE_ACCOUNT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isStaleAccount(lastUsedAt: string | null, now: Date) {
	if (!lastUsedAt) return true;
	return now.getTime() - Date.parse(lastUsedAt) > STALE_ACCOUNT_DAYS * DAY_MS;
}

type Policy =
	| { mode: "all" }
	| {
			mode: "selected";
			tediIds: string[];
			skills: Array<{ id: string; revision: number }>;
	  };

function policyLabel(
	policy: Policy,
	tediName: (id: string) => string,
	skillName: (id: string, revision: number) => string,
) {
	if (policy.mode === "all") return "Everyone in the organization";
	const names = [
		...policy.tediIds.map(tediName),
		...policy.skills.map((s) => skillName(s.id, s.revision)),
	];
	return names.length ? names.join(", ") : "No agents or skills";
}

export function ConnectionAccountAccess({ now = new Date() }: { now?: Date }) {
	const access = useQuery(
		osQuery.connections.listOrganizationAccountAccess.queryOptions({
			input: { limit: DIRECTORY_LIMIT, offset: 0 },
		}),
	);
	const tedis = useQuery(tediRosterQueryOptions(DIRECTORY_LIMIT));
	const skills = useQuery(skillCatalogQueryOptions(DIRECTORY_LIMIT));
	// Names come from the other two reads, so a failure in any of them would
	// otherwise show as "Unknown agent" or "No connected accounts yet".
	const reads = [access, tedis, skills];
	const combined = {
		isPending: reads.some((read) => read.isPending),
		isError: reads.some((read) => read.isError),
		isFetching: reads.some((read) => read.isFetching),
		error: reads.find((read) => read.isError)?.error ?? null,
		data: access.data,
		refetch: () =>
			Promise.all(reads.filter((read) => read.isError).map((r) => r.refetch())),
	};
	const [staleOnly, setStaleOnly] = useState(false);

	const tediName = (id: string) => {
		const tedi = tedis.data?.data.find((item) => item.id === id);
		return tedi?.displayName || tedi?.name || "Unknown agent";
	};
	const skillName = (id: string, revision: number) => {
		const skill = skills.data?.entries.find((item) => item.id === id);
		return `${skill?.title ?? "Unknown skill"} (revision ${revision})`;
	};
	const accounts = access.data?.accounts ?? [];
	const rows = staleOnly
		? accounts.filter((row) => isStaleAccount(row.lastUsedAt, now))
		: accounts;

	return (
		<div className="grid gap-4" data-connection-account-access>
			<div className="flex min-h-8 items-center gap-3">
				<Switch
					aria-label="Show only stale accounts"
					checked={staleOnly}
					onCheckedChange={setStaleOnly}
				/>
				<span>Stale accounts only</span>
				<span className="text-kumo-subtle type-tedix-label">
					Not used in the last {STALE_ACCOUNT_DAYS} days
				</span>
			</div>
			<ListState
				query={combined}
				label="account access"
				rows={4}
				isEmpty={rows.length === 0}
				empty={
					<ListEmpty
						title={
							staleOnly ? "No stale accounts" : "No connected accounts yet"
						}
						description={
							staleOnly
								? "Every connected account was used recently."
								: "When an account is connected, who can use it and when it was last used appears here."
						}
					/>
				}
			>
				<table className="w-full text-left" aria-label="Account access">
					<thead>
						<tr className="text-kumo-subtle type-tedix-label">
							<th>Account</th>
							<th>Allowed to use it</th>
							<th>Last used</th>
						</tr>
					</thead>
					<tbody>
						{rows.map((row) => {
							const policies = [row.providerGrants, row.accountGrants].filter(
								(policy): policy is Policy => policy !== null,
							);
							return (
								<tr
									key={`${row.providerId}:${row.accountId ?? "default"}`}
									data-account-row={row.accountId ?? row.providerId}
								>
									<td>
										{row.providerId}
										{row.label ? ` · ${row.label}` : ""}
									</td>
									<td>
										{policies
											.map((policy) => policyLabel(policy, tediName, skillName))
											.join("; ")}
									</td>
									<td>
										{row.lastUsedAt
											? relativeTime(row.lastUsedAt, now)
											: "No recorded use"}
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</ListState>
		</div>
	);
}
