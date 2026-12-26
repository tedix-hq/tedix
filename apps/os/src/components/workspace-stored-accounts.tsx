import { Plugs } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { useStoredAccounts } from "@/lib/stored-accounts";

/** The accounts a workspace can use, listed without checking any of them. */
export function WorkspaceStoredAccounts() {
	const { personal, shared, accounts } = useStoredAccounts();
	const failed = [personal, shared].filter((query) => query.isError);
	return (
		<div className="grid gap-3" data-stored-accounts>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SectionEyebrow
					title="Connected accounts"
					count={personal.data && shared.data ? accounts.length : undefined}
				/>
				<Button
					render={<Link href="/account/connections?status=all" />}
					size="sm"
				>
					Connect app
				</Button>
			</div>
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
						description="Connect an app, then attach the resources you need."
					/>
				}
			>
				<ul className="m-0 grid list-none gap-1 p-0">
					{accounts.map((account) => (
						<li
							key={`${account.appId}:${account.tokenScope}:${account.connectionInstanceId ?? ""}`}
							className="grid gap-1 rounded-lg px-4 py-3"
						>
							<Text as="strong" weight="medium" truncate>
								{account.providerName}
							</Text>
							<Text as="span" role="label" tone="secondary" truncate>
								{account.tokenScope === "tenant"
									? "Shared account"
									: `Your account${account.instanceLabel ? ` · ${account.instanceLabel}` : ""}`}
							</Text>
						</li>
					))}
				</ul>
			</ListState>
			<Text as="p" role="label" tone="secondary" className="m-0">
				Tedix checks an account when you use it. See current status in{" "}
				<Link href="/account/connections">Connections</Link>.
			</Text>
		</div>
	);
}
