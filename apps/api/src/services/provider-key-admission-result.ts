import type { OwnKeyFallback } from "@tedix/api-contract/schemas/model-fallback";
import type { ProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import type { AuthorizeRuntimeInferenceResponse } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { ProviderTransition } from "./provider-transitions";

type Denied = Extract<AuthorizeRuntimeInferenceResponse, { allowed: false }>;

export type ProviderKeyAdmission =
	| {
			kind: "none";
			transitions?: ProviderTransition[];
			/** Set when the call moved from an own key to Tedix credits. */
			ownKeyFallback?: OwnKeyFallback;
	  }
	| { kind: "denied"; response: Denied; transitions?: ProviderTransition[] }
	| ({
			kind: "key";
			providerKeyId: string;
			identity: ProviderExecutionIdentity;
			requiresRate?: boolean;
			transitions?: ProviderTransition[];
	  } & (
			| { awsCredentials: { accessKeyId: string; secretAccessKey: string } }
			| { apiKey: string; extraHeaders?: Record<string, string> }
	  ));

export type KeyRefusal = Extract<ProviderKeyAdmission, { kind: "denied" }>;

export const denyProviderKey = (
	code: Denied["code"],
	message: string,
): KeyRefusal => ({
	kind: "denied",
	response: { allowed: false, code, message, entitlement: null },
});
