import type { ReactNode } from "react";
import { Plugs } from "@phosphor-icons/react";
import { AppTabHeader } from "@/components/app-detail-tab-shared";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { formatCount } from "@/lib/format";
import { useStoredAccounts } from "@/lib/stored-accounts";

/** The connected accounts, listed without checking any of them. */
export function StoredAccounts({
	hideWhenEmpty,
	children,
}: {
	hideWhenEmpty?: boolean;
	children?: ReactNode;
}) {
	const { personal, shared, accounts } = useStoredAccounts();
	if (
		hideWhenEmpty &&
		personal.isSuccess &&
		shared.isSuccess &&
		!accounts.length
	)
		return null;
	const failed = [personal, shared].filter((query) => query.isError);
	return (
		<div className="grid gap-3" data-stored-accounts>
			<AppTabHeader
				title="Connected accounts"
				count={
					personal.data && shared.data
						? formatCount(accounts.length)
						: undefined
				}
				actions={
					<Button
						render={
							<Link
								variant="plain"
								className="text-kumo-default!"
								href="/account/connections?status=all"
							/>
						}
						variant="outline"
						size="sm"
					>
						Connect app
					</Button>
				}
			/>
			<ListState
				query={{
					isPending: personal.isPending || shared.isPending,
					isError: failed.length > 0,
					isFetching: personal.isFetching || shared.isFetching,
					error: failed[0]?.error,
					data: personal.data && shared.data,
					refetch: () => Promise.all(failed.map((query) => query.refetch())),
				}}
				label="connections"
				rows={2}
				isEmpty={accounts.length === 0}
				empty={
					<ListEmpty
						icon={<Plugs size={20} />}
						title="No connected accounts yet"
						description="Connect an account to choose which files or messages Tedix can access. Apps that need no sign-in are ready without one."
					/>
				}
			>
				<Collection aria-label="Connected accounts">
					{accounts.map((account) => (
						<li
							key={`${account.appId}:${account.tokenScope}:${account.connectionInstanceId ?? ""}`}
							className="grid gap-0.5 px-4 py-3"
						>
							<Text as="span" truncate>
								{account.providerName}
							</Text>
							<Text as="span" role="label" tone="secondary" truncate>
								{account.tokenScope === "tenant"
									? "Shared account"
									: `Your account${account.instanceLabel ? ` · ${account.instanceLabel}` : ""}`}
							</Text>
						</li>
					))}
				</Collection>
			</ListState>
			<Text as="p" role="label" tone="secondary" className="m-0">
				Tedix checks an account when you use it. See current status in{" "}
				<Link href="/account/connections">Connections</Link>.
			</Text>
			{children}
		</div>
	);
}
