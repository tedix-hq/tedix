import type { App } from "@tedix/api-contract/schemas/app";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ReactNode } from "react";
import { cn } from "@/components/kumo/cn";
import { Text } from "@/components/kumo/text";
import {
	LIMITED_ACCESS,
	missingPermissions,
} from "@/components/account-list-model";
import {
	accountScopesUsed,
	accountsPerNeed,
} from "@/components/apps-page-model";

type AppIdentity = Pick<App, "id" | "slug" | "metadata">;

export function appConnectionRows(
	app: AppIdentity,
	rows: ConnectionInventoryRow[],
): ConnectionInventoryRow[] {
	return rows.filter((row) =>
		row.references.some((reference) => accountScopesUsed(reference, app)),
	);
}

/** The app page's Account line. A hint means someone has to act. */
export function appAccountFact(
	app: AppIdentity,
	rows: readonly ConnectionInventoryRow[],
): { value: string; hint?: string } {
	const connected = (row: ConnectionInventoryRow) =>
		!row.refusedAt &&
		row.accountState === "present" &&
		row.connection?.status === "connected";
	const complete = (row: ConnectionInventoryRow) =>
		connected(row) && !missingPermissions(row).length;
	const needs = accountsPerNeed(rows, app);
	const attention = {
		value: "Connection needs attention",
		hint: "Reconnect the account in Connections.",
	};
	if (
		needs.some(
			(accounts) =>
				accounts.some((row) => row.refusedAt) && !accounts.some(connected),
		)
	)
		return attention;
	// A complete account does not make up for a limited one the app also needs.
	if (
		needs.some(
			(accounts) => accounts.some(connected) && !accounts.some(complete),
		)
	)
		return {
			value: LIMITED_ACCESS,
			hint: "Some permissions were left out. Reconnect the account in Connections and allow them.",
		};
	const scopes = new Set(
		needs.flatMap((accounts) =>
			accounts.filter(complete).map((row) => row.scope),
		),
	);
	if (scopes.size)
		return {
			value:
				scopes.size > 1
					? "Organization and personal accounts connected"
					: scopes.has("tenant")
						? "Organization account connected"
						: "Personal account connected",
		};
	if (rows.length) return attention;
	return { value: "No account requirement discovered" };
}

export function LifecycleFact({
	label,
	value,
	hint,
	className,
}: {
	label: string;
	value: string;
	/** Shown only when the state needs someone to act. */
	hint?: string | null;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"grid min-w-0 content-start gap-0.5 px-3 py-2.5",
				className,
			)}
		>
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<dd className="m-0 grid gap-0.5">
				<Text as="strong" weight="medium">
					{value}
				</Text>
				{hint ? (
					<Text as="span" role="body" tone="secondary">
						{hint}
					</Text>
				) : null}
			</dd>
		</div>
	);
}

export function LifecycleExplanation({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="grid gap-0.5">
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<Text as="dd" role="body" className="m-0">
				{children}
			</Text>
		</div>
	);
}
