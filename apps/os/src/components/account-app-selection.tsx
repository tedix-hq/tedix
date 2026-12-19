import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { useState } from "react";
import {
	accountLabel,
	appNames,
	type Reference,
} from "@/components/account-list-model";
import type { AccountListProps } from "@/components/account-list-props";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";

export function AccountAppSelection({
	accounts,
	props,
}: {
	accounts: ConnectionInventoryRow[];
	props: AccountListProps;
}) {
	const [selection, setSelection] = useState<{
		row: ConnectionInventoryRow;
		app: Reference;
	} | null>(null);
	if (!props.canBind) return null;
	const eligibleAccounts = accounts.filter(
		(row) => row.connectionInstanceId && row.bindingTargets?.length,
	);
	const apps = new Map(
		eligibleAccounts
			.flatMap((row) => row.bindingTargets ?? [])
			.map((app) => [app.appId, app] as const),
	);
	if (!apps.size) return null;
	const referencesComplete = accounts.every((row) => row.referencesComplete);
	return (
		<section className="grid gap-2 py-2" aria-label="App account assignment">
			<Text weight="medium">App account assignment</Text>
			{[...apps.values()].map((app) => {
				const name = appNames([app])[0];
				const current = accounts.find((row) =>
					row.references.some((reference) => reference.appId === app.appId),
				);
				return (
					<div
						key={app.appId}
						data-app-account={app.appSlug}
						className="grid gap-1"
					>
						<Text role="body">
							{current
								? `${name} uses ${accountLabel(current)}`
								: referencesComplete
									? `${name} uses no account yet`
									: `Couldn't check which account ${name} uses`}
						</Text>
						<div className="flex flex-wrap gap-2">
							{eligibleAccounts
								.filter(
									(row) =>
										row !== current &&
										row.bindingTargets?.some(
											(target) => target.appId === app.appId,
										),
								)
								.map((row) => (
									<Button
										key={row.connectionInstanceId}
										size="sm"
										variant="outline"
										multiline
										className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
										disabled={props.isBinding || row.accountState !== "present"}
										onClick={() => setSelection({ row, app })}
									>
										Use {accountLabel(row)} for {name}
									</Button>
								))}
						</div>
					</div>
				);
			})}
			<Dialog
				open={selection !== null}
				onOpenChange={(open) => {
					if (!open) setSelection(null);
				}}
			>
				{selection && (
					<DialogContent>
						<DialogHeader>
							<DialogTitle>
								Change the account for {appNames([selection.app])[0]}?
							</DialogTitle>
							<DialogDescription>
								{appNames([selection.app])[0]} will use{" "}
								{accountLabel(selection.row)}. This changes the account for
								future calls to that app.
							</DialogDescription>
						</DialogHeader>
						<DialogFooter>
							<Button variant="outline" onClick={() => setSelection(null)}>
								Cancel
							</Button>
							<Button
								disabled={props.isBinding}
								onClick={() => {
									props.onBind(selection.row, selection.app);
									setSelection(null);
								}}
							>
								Use this account
							</Button>
						</DialogFooter>
					</DialogContent>
				)}
			</Dialog>
		</section>
	);
}
