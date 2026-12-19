import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import type { resolveCallerTrustTier } from "@tedix/mcp-shared/auth/caller-trust";
import type { outboundTraceMeta } from "@tedix/mcp-shared/trace-context";
import type {
	connectionCredentialReceipt,
	ForwardedConnectionCredential,
} from "./credential-errors";
import type { getTedixManagedTediHost } from "./managed-mcp-auth";

export interface McpTransportAuth {
	kind: "authorized";
	headers: Record<string, string>;
	managedTediHost: ReturnType<typeof getTedixManagedTediHost>;
	usesInternalTediServiceBinding: boolean;
	usesModernOnlyDocsServiceBinding: boolean;
	callerTrustTier: ReturnType<typeof resolveCallerTrustTier>;
	forwardLabel: string | undefined;
	forwardedCredential: ForwardedConnectionCredential | undefined;
	probeCredential: SelectedConnectionCredential | undefined;
	selectedCredential: SelectedConnectionCredential | undefined;
	verifiedPolicyToken: string | undefined;
	credentialReceipt: ReturnType<typeof connectionCredentialReceipt>;
	outboundTrace: ReturnType<typeof outboundTraceMeta>;
	outboundTraceparent: string | undefined;
}
