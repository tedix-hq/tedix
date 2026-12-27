import {
	isStaleAccount,
	STALE_ACCOUNT_DAYS,
} from "@tedix/api-contract/schemas/connection-account-access";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { friendlyProviderName } from "@/components/account-list-model";
import { CopyableId } from "@/components/kumo/page-shell";
import { Switch } from "@/components/kumo/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { ListEmpty, ListState } from "@/components/list-state";
import { osQuery } from "@/lib/os-query-options";
import { skillCatalogQueryOptions } from "@/lib/query-options/skills";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { relativeTime } from "@/lib/time";

const DIRECTORY_LIMIT = 100;

type Policy =
	| { mode: "all" }
	| {
			mode: "selected";
			tediIds: string[];
			skills: Array<{ id: string; revision: number }>;
	  };

function policyLabel(
	policy: Policy,
	tediName: (id: string) => string | undefined,
	skillName: (id: string) => string | undefined,
) {
	if (policy.mode === "all") return "Everyone in the organization";
	const consumers = [
		...policy.tediIds.map((id) => ({
			id,
			kind: "agent",
			name: tediName(id),
			revision: undefined,
		})),
		...policy.skills.map(({ id, revision }) => ({
			id,
			kind: "skill",
			name: skillName(id),
			revision,
		})),
	];
	if (consumers.length === 0) return "No agents or skills";
	return consumers.map(({ id, kind, name, revision }, index) => (
		<Fragment key={`${kind}:${id}:${revision ?? ""}`}>
			{index > 0 ? ", " : null}
			{name ||
				(kind === "agent" ? "Agent name not listed" : "Skill name not listed")}
			{revision !== undefined ? ` (revision ${revision})` : null}
			{!name ? (
				<>
					{" "}
					<CopyableId value={id} label={`${kind} ID`} />
				</>
			) : null}
		</Fragment>
	));
}

export function ConnectionAccountAccess({ now = new Date() }: { now?: Date }) {
	const access = useQuery(
		osQuery.connections.listOrganizationAccountAccess.queryOptions({
			input: { limit: DIRECTORY_LIMIT, offset: 0 },
		}),
	);
	const tedis = useQuery(tediRosterQueryOptions(DIRECTORY_LIMIT));
	const skills = useQuery(skillCatalogQueryOptions(DIRECTORY_LIMIT));
	// Wait for both directories before showing which names are missing.
	const listQuery = {
		isPending: access.isPending || tedis.isPending || skills.isPending,
		isError: access.isError,
		isFetching: access.isFetching,
		error: access.error,
		data: access.data,
		refetch: access.refetch,
	};
	const [staleOnly, setStaleOnly] = useState(false);

	const tediName = (id: string) => {
		const tedi = tedis.data?.data.find((item) => item.id === id);
		return tedi?.displayName || tedi?.name;
	};
	const skillName = (id: string) =>
		skills.data?.entries.find((item) => item.id === id)?.title;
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
				<span className="type-tedix-body">Stale accounts only</span>
				<span className="text-kumo-subtle type-tedix-label">
					Not used in the last {STALE_ACCOUNT_DAYS} days
				</span>
			</div>
			<ListState
				query={listQuery}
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
				{tedis.isError || skills.isError ? (
					<p className="text-kumo-subtle type-tedix-caption">
						Some agent or skill names could not be loaded. Missing names are
						shown with their IDs.
					</p>
				) : null}
				<Table aria-label="Account access" scrollLabel="Account access table">
					<TableHeader>
						<TableRow>
							<TableHead>Account</TableHead>
							<TableHead>Allowed to use it</TableHead>
							<TableHead>Last used</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.map((row) => (
							<TableRow
								key={`${row.providerId}:${row.accountId ?? "default"}`}
								data-account-row={row.accountId ?? row.providerId}
							>
								<TableCell className="whitespace-normal">
									{friendlyProviderName({
										appId: row.providerId,
										// An API not yet updated sends no name.
										name: row.providerName ?? row.providerId,
									})}
									{row.label ? ` · ${row.label}` : ""}
								</TableCell>
								<TableCell className="whitespace-normal">
									{row.providerGrants
										? policyLabel(row.providerGrants, tediName, skillName)
										: null}
									{row.providerGrants && row.accountGrants ? "; " : null}
									{row.accountGrants
										? policyLabel(row.accountGrants, tediName, skillName)
										: null}
								</TableCell>
								<TableCell>
									{row.lastUsedAt
										? relativeTime(row.lastUsedAt, now)
										: "No recorded use"}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</ListState>
		</div>
	);
}
