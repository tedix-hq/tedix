import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import type { ReactNode } from "react";
import type {
	AccountGroup,
	AccountOwner,
	Reference,
	ServiceHealth,
} from "@/components/account-list-model";

export interface AccountListProps {
	owner: AccountOwner;
	groups: AccountGroup[];
	/** Search and status filters affect the list while details use the full groups. */
	visibleGroups?: AccountGroup[];
	/** When the inventory was read; the result of each row's last check. */
	checkedAt?: string;
	isChecking: boolean;
	onCheck: () => void;
	canManage: (row: ConnectionInventoryRow) => boolean;
	deniedReason: (row: ConnectionInventoryRow) => string;
	canAdd: (provider: ConnectionProvider) => boolean;
	canBind: boolean;
	isConnecting: boolean;
	isDisconnecting: boolean;
	isBinding: boolean;
	onConnect: (row: ConnectionInventoryRow) => void;
	onReconnect: (row: ConnectionInventoryRow) => void;
	onDisconnect: (row: ConnectionInventoryRow) => void;
	onRename: (row: ConnectionInventoryRow) => void;
	onAdd: (provider: ConnectionProvider) => void;
	onAccountModeChange?: (
		provider: ConnectionProvider,
		accountMode: "single" | "multiple",
	) => void;
	isAccountModePending?: boolean;
	onBind: (row: ConnectionInventoryRow, reference: Reference) => void;
	/** Org admin override; null returns the account to its provider default. */
	onSetAccessCheck?: (
		row: ConnectionInventoryRow,
		checkEachPersonsAccess: boolean | null,
	) => void;
	isSettingAccessCheck?: boolean;
	renderConsumerGrants?: (row: ConnectionInventoryRow) => ReactNode;
	serviceHealth: Record<string, ServiceHealth | undefined>;
	onCheckService: (appSlugs: string[]) => void;
	/** Open "Available to connect" without a click (search, filters, empty list). */
	availableOpen?: boolean;
}
