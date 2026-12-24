import { MCP_SCOPE_POLICY } from "@tedix/api-contract/utils/mcp-scope-catalog";
import { CAPABILITY_SCOPES, TEDI_MCP_SCOPES } from "./scopes";

/** Human consent presets are bounded by the resource's offered permissions. */
export type HumanConsentPreset =
	| "minimal"
	| "read"
	| "tasks"
	| "all"
	| "custom";
export const CONSENT_PROTOCOL_SCOPES = Object.keys(
	MCP_SCOPE_POLICY.protocolScopes,
);
export const MINIMAL_CONSENT_SCOPES = [
	"openid",
	"profile",
	"email",
	"offline_access",
] as const;
/** The one permission a client needs to use an organization's AI models. */
export const INFERENCE_CONSENT_SCOPE = "inference.invoke";
/**
 * The inference resource registers this scope and nothing else. A resource that
 * mixes it with other permissions gets the ordinary consent choices.
 */
export function isInferenceConsentResource(
	supported: readonly string[],
): boolean {
	return supported.length === 1 && supported[0] === INFERENCE_CONSENT_SCOPE;
}
/** Optional human Connect choices, not the permissions selected or issued. */
export const HUMAN_CONNECT_CONSENT_SCOPES: readonly string[] = [
	...CAPABILITY_SCOPES,
	...Object.keys(MCP_SCOPE_POLICY.connectionScopes),
];

/** Gateways may support fewer capabilities; never request unknown authority. */
export function selectConnectConsentRequestScopes(
	supported: readonly string[],
	platformAdministration = false,
): string[] {
	const known = new Set<string>(HUMAN_CONNECT_CONSENT_SCOPES);
	if (platformAdministration) known.add("platform:admin");
	return [...new Set(supported)].filter((scope) => known.has(scope));
}
const readScopes = new Set<string>([
	...CAPABILITY_SCOPES.filter((scope) => scope.endsWith(".read")),
	...TEDI_MCP_SCOPES.filter((scope) => scope.endsWith(".read")),
	...Object.entries(MCP_SCOPE_POLICY.connectionScopes)
		.filter(([, definition]) => definition.readOnly)
		.map(([name]) => name),
	...CONSENT_PROTOCOL_SCOPES,
]);
export function isReadConsentScope(scope: string): boolean {
	return readScopes.has(scope);
}
const protocolScopes = new Set<string>(CONSENT_PROTOCOL_SCOPES);
const humanCapabilityScopes = new Set<string>([
	...HUMAN_CONNECT_CONSENT_SCOPES,
	...TEDI_MCP_SCOPES,
]);
/**
 * The member request envelope: read and write, never administration. Unknown
 * scopes are excluded even when their prefix looks harmless. A host that needs
 * more steps up through an insufficient_scope challenge.
 */
export function isMemberConsentScope(scope: string): boolean {
	if (protocolScopes.has(scope)) return true;
	if (!humanCapabilityScopes.has(scope)) return false;
	return (
		isReadConsentScope(scope) ||
		scope.endsWith(".write") ||
		scope === "connections.execute"
	);
}
/** What a third-party MCP host declares and is first asked to request. */
export const MEMBER_CLIENT_SCOPE = [
	...CONSENT_PROTOCOL_SCOPES,
	...HUMAN_CONNECT_CONSENT_SCOPES,
]
	.filter(isMemberConsentScope)
	.join(" ");
export function selectConsentPreset(
	offered: readonly { name: string; required?: boolean }[],
	preset: Exclude<HumanConsentPreset, "custom">,
): string[] {
	return [
		...new Set(
			offered
				.filter(
					(scope) =>
						preset === "all" ||
						(preset === "minimal"
							? MINIMAL_CONSENT_SCOPES.some((name) => name === scope.name)
							: preset === "tasks"
								? isMemberConsentScope(scope.name)
								: isReadConsentScope(scope.name)),
				)
				.map((scope) => scope.name),
		),
	];
}
export function isReadOnlyConsentSelection(scopes: readonly string[]): boolean {
	return scopes.every(isReadConsentScope);
}
