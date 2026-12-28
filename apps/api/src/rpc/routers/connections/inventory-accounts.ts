import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";

export type AppPin = { providerId?: string; connectionInstanceId?: string };
export type InventoryAccount = Omit<
	ConnectionInventoryRow,
	"capabilities" | "toolCapabilities" | "toolCapabilitiesComplete"
>;

/**
 * One row per account. The default row keeps only apps no listed named
 * account claims, and a named slot that adopted the default login absorbs
 * it: the same Descope grant is one account, not two.
 */
export function foldDefaultAccounts<T extends InventoryAccount>(
	rows: readonly T[],
	input: {
		instances: readonly {
			id: string;
			providerId: string;
			tokenIds: readonly string[];
		}[];
		defaultTokenIds: ReadonlyMap<string, string>;
		/** The named account recorded as using a provider's default login. */
		sharedWith?: ReadonlyMap<string, string>;
		pins: ReadonlyMap<string, AppPin>;
	},
): T[] {
	const listed = new Set(rows.map((row) => row.connectionInstanceId));
	const claimed = (providerId: string, appId: string) => {
		const pin = input.pins.get(appId);
		return (
			pin?.providerId === providerId &&
			!!pin.connectionInstanceId &&
			listed.has(pin.connectionInstanceId)
		);
	};
	const adopted = new Map<string, T>();
	const result: T[] = [];
	for (const row of rows) {
		if (row.connectionInstanceId) {
			result.push(row);
			continue;
		}
		const own = {
			...row,
			references: row.references.filter(
				(reference) => !claimed(row.provider.appId, reference.appId),
			),
		};
		const tokenId = input.defaultTokenIds.get(row.provider.appId);
		const adopter = tokenId
			? input.instances.find(
					(instance) =>
						instance.providerId === row.provider.appId &&
						instance.tokenIds.includes(tokenId) &&
						listed.has(instance.id),
				)
			: input.instances.find(
					({ id }) =>
						id === input.sharedWith?.get(row.provider.appId) && listed.has(id),
				);
		if (adopter) adopted.set(adopter.id, own);
		else result.push(own);
	}
	return result.map((row) => {
		const base = row.connectionInstanceId
			? adopted.get(row.connectionInstanceId)
			: undefined;
		if (!base) return row;
		return {
			...row,
			isDefault: true,
			accountEmail: row.accountEmail ?? base.accountEmail,
			...(base.refusedAt && { refusedAt: base.refusedAt }),
			references: [
				...row.references,
				...base.references.filter(
					(reference) =>
						!row.references.some((own) => own.appId === reference.appId),
				),
			],
		};
	});
}

/**
 * Only rows the caller can see decide whether the inventory is verified. A
 * catalog provider that is neither referenced nor connected is skipped before
 * this check, so a failed read of it can never raise a page-level issue that
 * names no account.
 */
export function isInventoryVerified(
	rows: readonly Pick<ConnectionInventoryRow, "accountState">[],
): boolean {
	return rows.every(
		(row) =>
			row.accountState !== "unknown" && row.accountState !== "restricted",
	);
}

/** A check that found no usable sign-in already says what is wrong. */
export function refusedAccount(
	state: ConnectionInventoryRow["accountState"],
	mark: { since: string } | undefined,
) {
	return mark && state !== "missing" && state !== "expired"
		? { refusedAt: mark.since }
		: {};
}

/** Include setup targets in either ownership scope, but not the global catalog.
 * A reference makes a provider relevant; it never proves credential presence or access.
 */
export function isInventoryProviderVisible(
	accountState: ConnectionInventoryRow["accountState"],
	hasReferences: boolean,
	explicitlyRequested: boolean,
): boolean {
	return (
		explicitlyRequested ||
		hasReferences ||
		accountState === "present" ||
		accountState === "expired"
	);
}
