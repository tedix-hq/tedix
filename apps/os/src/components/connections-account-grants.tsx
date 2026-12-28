import {
	CONNECTION_ACCESS_LIST_NAMES,
	connectionPolicyAllows,
	type ConnectionAccessList,
} from "@tedix/api-contract/schemas/connection-credentials";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { useInfiniteQuery, useQueries } from "@tanstack/react-query";
import {
	accountLabel as accountDisplayLabel,
	friendlyProviderName,
} from "@/components/account-list-model";
import { Text } from "@/components/kumo/text";
import { Link } from "@/components/kumo/link";
import { LoadError } from "@/components/kumo/alert";
import { ConnectionConsumerGrantsEditor } from "@/components/connection-consumer-grants";
import { ConnectionResourceLimitsEditor } from "@/components/connection-resource-limits";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import {
	connectionAccessDecision,
	personalConnectionGrantEffect,
} from "@/lib/interaction-card-kind";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import { connectionAccessInboxQueryOptions } from "@/lib/query-options/work-operations";

function PersonalAccountAccess({
	providerId,
	connectionInstanceId,
	lists,
}: {
	providerId: string;
	connectionInstanceId?: string;
	lists: readonly ConnectionAccessList[];
}) {
	const policies = useQueries({
		queries: lists.map((list) =>
			osQuery.connections.getConsumerGrants.queryOptions({
				input: {
					providerId,
					scope: "user",
					...(list === "account" ? { connectionInstanceId } : {}),
				},
				meta: LIVE_QUERY_META,
				staleTime: 0,
			}),
		),
	});
	const inbox = useInfiniteQuery(connectionAccessInboxQueryOptions());
	useLoadRemainingPages(inbox);
	const ready = policies.every((policy) => policy.isSuccess);
	const restricted = lists.filter(
		(_, index) => policies[index]?.data?.mode === "selected",
	);
	const requests = inbox.data?.pages.flatMap((page) => page.data) ?? [];
	const matching = requests.flatMap(
		({ request, canRespond, effectiveState }) => {
			if (!canRespond || effectiveState !== "open") return [];
			const access = connectionAccessDecision(request);
			if (
				access?.scope !== "user" ||
				access.providerId !== providerId ||
				access.connectionInstanceId !== connectionInstanceId
			)
				return [];
			return [{ request, access }];
		},
	);
	return (
		<section className="grid gap-2">
			<Text as="h4" weight="medium" className="m-0">
				Effective access
			</Text>
			<Text tone="secondary">
				{!ready
					? "Effective access is unavailable until the lists load."
					: restricted.length
						? `Limited by ${restricted.map((list) => `“${CONNECTION_ACCESS_LIST_NAMES[list]}”`).join(" and ")}.`
						: "The saved lists do not restrict access."}
			</Text>
			{matching.length > 0 && (
				<ul className="m-0 grid list-none gap-3 p-0">
					{matching.map(({ request, access }) => {
						const blocking = lists.filter((_, index) => {
							const policy = policies[index]?.data;
							return policy && !connectionPolicyAllows(policy, access);
						});
						return (
							<li key={request.id}>
								<Link href={`/work/interactions/${request.id}`}>
									{request.subject}
								</Link>
								{ready && (
									<Text tone="secondary">
										{blocking.length
											? `Blocked by ${blocking.map((list) => `“${CONNECTION_ACCESS_LIST_NAMES[list]}”`).join(" and ")}.`
											: "Allowed by the saved lists."}
									</Text>
								)}
								<Text tone="secondary">
									{personalConnectionGrantEffect(access)}
								</Text>
							</li>
						);
					})}
				</ul>
			)}
			{inbox.isError && (
				<LoadError
					title="Could not load pending access decisions"
					error={inbox.error}
					retrying={inbox.isFetching}
					onRetry={() => {
						if (inbox.isFetchNextPageError) void inbox.fetchNextPage();
						else void inbox.refetch();
					}}
				/>
			)}
		</section>
	);
}

/** Both lists that can refuse an account, each with its own switch. */
function AccountLists({
	row,
	canManage,
	scope,
}: {
	row: ConnectionInventoryRow;
	canManage: boolean;
	scope: "tenant" | "user";
}) {
	const personal = scope === "user";
	const service = friendlyProviderName(row.provider);
	const lists = row.connectionInstanceId
		? (["account", "app"] as const)
		: (["app"] as const);
	return (
		<div className="grid gap-4">
			<Text tone="secondary">
				{personal
					? "You can always use this account yourself, also from your chat and coding apps."
					: "Connected agents can use this account only while it is open to everyone in the organization."}
				{lists.length > 1
					? " A tedi or skill must be allowed by both lists below, even if one switch is on."
					: null}
			</Text>
			{personal && (
				<PersonalAccountAccess
					providerId={row.provider.appId}
					connectionInstanceId={row.connectionInstanceId}
					lists={lists}
				/>
			)}
			{lists.map((list) => (
				<section
					key={list}
					className="grid gap-3 rounded-lg border border-kumo-line p-4"
				>
					<Text as="h4" weight="medium" className="m-0">
						{CONNECTION_ACCESS_LIST_NAMES[list]}
					</Text>
					<ConnectionConsumerGrantsEditor
						scope={scope}
						providerId={row.provider.appId}
						connectionInstanceId={
							list === "account" ? row.connectionInstanceId : undefined
						}
						accountLabel={
							list === "app"
								? `all ${service} accounts`
								: accountDisplayLabel(row)
						}
						subject={
							list === "account"
								? "this account"
								: `any of ${personal ? "your" : "the organization’s"} ${service} accounts`
						}
						canManage={canManage}
					/>
				</section>
			))}
		</div>
	);
}

export function renderAccountGrants({
	scope,
	canManageConnections,
	canManagePersonalConnections,
}: {
	scope: "organization" | "personal";
	canManageConnections: boolean;
	canManagePersonalConnections: boolean;
}) {
	return scope === "organization"
		? (row: ConnectionInventoryRow) => (
				<div className="grid gap-4">
					<AccountLists
						row={row}
						scope="tenant"
						canManage={canManageConnections}
					/>
					<ConnectionResourceLimitsEditor
						row={row}
						canManage={canManageConnections}
					/>
				</div>
			)
		: (row: ConnectionInventoryRow) =>
				row.scope === "user" ? (
					<AccountLists
						row={row}
						scope="user"
						canManage={canManagePersonalConnections}
					/>
				) : null;
}
