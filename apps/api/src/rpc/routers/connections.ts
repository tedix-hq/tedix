import {
	getAllowedResources,
	setAllowedResources,
} from "./connections/resource-limits";
import {
	getConsumerGrants,
	setConsumerGrants,
} from "./connections/consumer-grants";
import { getConnectionsOverview } from "./connections/inventory";
import { listOrganizationAccountAccess } from "./connections/account-access";
/**
 * connections router composition.
 * Capability handlers and shared policy live in ./connections/.
 */
import { storeApiKey } from "./connections/api-key-store";
import { createProvider } from "./connections/provider-create-direct";
import { getTediConnections } from "./connections/tedi-connections";
import { fetchTediToken } from "./connections/tedi-token";
import {
	auditProviderSettings,
	listProviders,
	recordProviderRegistration,
	setProviderAccountMode,
} from "./connections/connection-providers-read";
import {
	bindConnectionInstance,
	createConnectionInstance,
	preparePersonalConnection,
	renameConnectionInstance,
	setConnectionAccessCheck,
} from "./connections/connection-instances";
import {
	getUserConnections,
	initiateConnection,
} from "./connections/connection-initiate";
import {
	disconnectProvider,
	fetchOrgToken,
	fetchToken,
} from "./connections/connection-tokens";
import { adaptiveConnect } from "./connections/adaptive-connect";
import { createProviderFromMcp } from "./connections/provider-create-mcp";
import {
	deleteProvider,
	updateProviderMetadata,
} from "./connections/provider-metadata";
import {
	createTediProvider,
	disconnectTediProvider,
	storeTediApiKey,
} from "./connections/tedi-providers";
import {
	redeemConnectTicket,
	stageConnectTicket,
} from "./connections/connect-tickets";
import { settleOutboundOAuth } from "./connections/outbound-oauth-settle";
import { saveExportToDrive } from "./connections/drive-export";
import { connectionsOs } from "./connections/policy-resolution";
import { fetchPoppyToken } from "./connections/poppy-credentials";
import { resolveToolGatewaySecret } from "./connections/tool-gateway";
import { readD1MigrationEvidence } from "./connections/d1-migration-evidence";
import { readPlatformCallCostParity } from "./connections/platform-call-cost-parity";
import { readOrganizationLogRetention } from "./connections/organization-log-retention";
import { readProviderModelRateReceipt } from "./connections/provider-model-rate-receipt";

// =============================================================================
// ROUTER
// =============================================================================

export const connectionsContractRouter = connectionsOs.router({
	getAllowedResources,
	setAllowedResources,
	getConsumerGrants,
	setConsumerGrants,
	createConnectionInstance,
	renameConnectionInstance,
	saveExportToDrive,
	setConnectionAccessCheck,
	preparePersonalConnection,
	stageConnectTicket,
	redeemConnectTicket,
	settleOutboundOAuth,
	bindConnectionInstance,
	getConnectionsOverview,
	listOrganizationAccountAccess,
	listProviders,
	setProviderAccountMode,
	auditProviderSettings,
	recordProviderRegistration,
	getUserConnections,
	initiateConnection,
	disconnectProvider,
	fetchToken,
	fetchTediToken,
	fetchOrgToken,
	fetchPoppyToken,
	resolveToolGatewaySecret,
	readD1MigrationEvidence,
	readPlatformCallCostParity,
	readOrganizationLogRetention,
	readProviderModelRateReceipt,
	getTediConnections,
	storeApiKey,
	createProvider,
	createProviderFromMcp,
	updateProviderMetadata,
	deleteProvider,
	createTediProvider,
	storeTediApiKey,
	disconnectTediProvider,
	adaptiveConnect,
});
