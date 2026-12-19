/**
 * Adapter Binding Specifications
 *
 * Declarative specifications for adapter secret bindings.
 * This is the single source of truth for:
 * - Required/optional binding slots per adapter type
 * - Non-sensitive config fields that stay in adapter.config
 * - Validation logic for bindings
 *
 * Shared between API runtime validation and OS form validation.
 *
 * @module @tedix/api-contract/schemas/adapter-bindings
 */

import type { BindingSlot } from "./adapter-binding-slots";
import {
	ADAPTER_CONFIG_FIELDS,
	type ConfigFieldSpec,
} from "./adapter-config-fields";
import type { AdapterType } from "./adapters";

/**
 * Complete specification for an adapter type
 */
export interface AdapterTypeSpec {
	/** Adapter type identifier */
	type: AdapterType;

	/** Human-readable name */
	name: string;

	/** Description for UI */
	description: string;

	/** Binding slots required/supported by this adapter */
	bindings: BindingSlot[];

	/** Non-sensitive config fields that stay in adapter.config */
	configFields: ConfigFieldSpec[];

	/** Whether this adapter type supports field mappings */
	supportsFieldMappings: boolean;

	/** Suggested verticals for this adapter type */
	suggestedVerticals?: string[];
}

// =============================================================================
// ADAPTER TYPE SPECIFICATIONS
// =============================================================================

/**
 * ADAPTER_TYPE_SPECS
 *
 * Declarative specifications for all adapter types.
 * This is the single source of truth for binding requirements.
 */
export const ADAPTER_TYPE_SPECS: Record<AdapterType, AdapterTypeSpec> = {
	klarna: {
		type: "klarna",
		name: "Klarna Shopping MCP",
		description:
			"Price comparison across 8+ European markets via Klarna's official MCP server",
		bindings: [],
		configFields: ADAPTER_CONFIG_FIELDS.klarna,
		supportsFieldMappings: true,
		suggestedVerticals: ["ecommerce", "price_comparison"],
	},

	shopify: {
		type: "shopify",
		name: "Shopify",
		description: "Connect your Shopify store via Storefront API",
		bindings: [
			{
				secretName: "SHOPIFY_STOREFRONT_TOKEN",
				label: "Storefront Access Token",
				description: "Storefront API access token from Shopify admin",
				required: true,
				configKey: "storefrontToken",
				pattern: /^[a-zA-Z0-9]{32}$/,
				example: "shpat_abc123def456...",
				docsUrl: "https://shopify.dev/docs/api/storefront",
			},
			// NOTE: storeDomain stays in config (non-sensitive per design decision)
		],
		configFields: ADAPTER_CONFIG_FIELDS.shopify,
		supportsFieldMappings: true,
		suggestedVerticals: ["ecommerce"],
	},

	custom: {
		type: "custom",
		name: "Custom API",
		description: "Connect any REST API with custom field mappings",
		bindings: [
			{
				secretName: "CUSTOM_API_KEY",
				label: "API Key",
				description: "API key or bearer token for authentication",
				required: false, // Custom APIs may not require auth
				configKey: "auth.token",
				example: "sk_live_abc123...",
			},
			{
				secretName: "CUSTOM_API_USERNAME",
				label: "Username",
				description: "Username for Basic authentication",
				required: false,
				configKey: "auth.username",
			},
			{
				secretName: "CUSTOM_API_PASSWORD",
				label: "Password",
				description: "Password for Basic authentication",
				required: false,
				configKey: "auth.password",
			},
			{
				secretName: "CUSTOM_OAUTH_CLIENT_ID",
				label: "OAuth Client ID",
				description: "OAuth 2.0 client ID",
				required: false,
				configKey: "auth.oauth2.clientId",
			},
			{
				secretName: "CUSTOM_OAUTH_CLIENT_SECRET",
				label: "OAuth Client Secret",
				description: "OAuth 2.0 client secret",
				required: false,
				configKey: "auth.oauth2.clientSecret",
			},
		],
		configFields: ADAPTER_CONFIG_FIELDS.custom,
		supportsFieldMappings: true,
		suggestedVerticals: ["*"],
	},

	webhook: {
		type: "webhook",
		name: "Webhook",
		description: "Receive real-time data updates via webhooks",
		bindings: [
			{
				secretName: "WEBHOOK_SECRET",
				label: "Webhook Secret",
				description: "Secret for signature verification",
				required: false,
				configKey: "secret",
				example: "whsec_abc123...",
			},
		],
		configFields: ADAPTER_CONFIG_FIELDS.webhook,
		supportsFieldMappings: true,
		suggestedVerticals: ["*"],
	},

	mcp: {
		type: "mcp",
		name: "External MCP",
		description: "Use a third-party MCP server as a data source",
		bindings: [], // No secrets required — service-binding auth uses the Worker's own MCP_SERVICE binding + PLATFORM_SERVICE_TOKEN, not a stored secret
		configFields: ADAPTER_CONFIG_FIELDS.mcp,
		supportsFieldMappings: true,
		suggestedVerticals: ["*"],
	},

	internal: {
		type: "internal",
		name: "Internal",
		description: "Connect to Tedix internal API endpoints (RPC/REST)",
		bindings: [
			{
				secretName: "TEDIX_API_TOKEN",
				label: "Tedix API Token",
				description:
					"Optional Bearer token or API key for Tedix API auth (recommended for REST mode)",
				required: false,
				configKey: "auth.token",
				example: "sk_live_abc123...",
			},
		],
		configFields: ADAPTER_CONFIG_FIELDS.internal,
		supportsFieldMappings: true,
		suggestedVerticals: ["*"],
	},
};

// =============================================================================
// VALIDATION TYPES
// =============================================================================

/**
 * Validation result for adapter bindings
 */
export interface BindingValidationResult {
	/** Whether all required bindings are present */
	valid: boolean;

	/** Missing required binding config keys */
	missing: string[];

	/** Warnings for optional bindings */
	warnings: string[];

	/** Errors from pattern validation */
	errors: Array<{ configKey: string; message: string }>;
}

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

/**
 * Get required binding slots for an adapter type
 *
 * @param adapterType - Adapter type to get bindings for
 * @returns Array of required binding slots
 *
 * @example
 * const requiredBindings = getRequiredBindings("klarna");
 * // Returns: [] for public MCP-backed providers
 */
export function getRequiredBindings(adapterType: AdapterType): BindingSlot[] {
	const spec = ADAPTER_TYPE_SPECS[adapterType];
	if (!spec) {
		throw new Error(`Unknown adapter type: ${adapterType}`);
	}

	return spec.bindings.filter((binding) => binding.required);
}

/**
 * Validate that required bindings are present for an adapter type
 *
 * @param adapterType - Adapter type to validate
 * @param bindings - Map of config keys to values (or existence check)
 * @param options - Validation options
 * @returns Validation result with missing bindings and errors
 *
 * @example
 * const result = validateBindings("shopify", { storefrontToken: "..." });
 * if (!result.valid) {
 *   console.error("Missing bindings:", result.missing);
 * }
 */
export function validateBindings(
	adapterType: AdapterType,
	bindings: Record<string, string | null | undefined>,
	options: {
		/** Validate values against pattern (default: false, only check presence) */
		validateValues?: boolean;
		/** Include warnings for missing optional bindings */
		includeWarnings?: boolean;
	} = {},
): BindingValidationResult {
	const spec = ADAPTER_TYPE_SPECS[adapterType];
	if (!spec) {
		return {
			valid: false,
			missing: [],
			warnings: [],
			errors: [
				{ configKey: "_spec", message: `Unknown adapter type: ${adapterType}` },
			],
		};
	}

	const missing: string[] = [];
	const warnings: string[] = [];
	const errors: Array<{ configKey: string; message: string }> = [];

	for (const binding of spec.bindings) {
		const value = bindings[binding.configKey];

		// Check required bindings
		if (binding.required && !value) {
			missing.push(binding.configKey);
			continue;
		}

		// Warn about optional bindings
		if (!binding.required && !value && options.includeWarnings) {
			warnings.push(
				`Optional binding ${binding.configKey} not provided (${binding.description})`,
			);
			continue;
		}

		// Validate value against pattern if provided
		if (options.validateValues && value && binding.pattern) {
			if (!binding.pattern.test(value)) {
				errors.push({
					configKey: binding.configKey,
					message: `Value does not match expected format. Example: ${binding.example}`,
				});
			}
		}
	}

	return {
		valid: missing.length === 0 && errors.length === 0,
		missing,
		warnings,
		errors,
	};
}

/**
 * Get binding slot by config key
 *
 * @param adapterType - Adapter type
 * @param configKey - Config key to find
 * @returns Binding slot or undefined
 */
export function getBindingByConfigKey(
	adapterType: AdapterType,
	configKey: string,
): BindingSlot | undefined {
	const spec = ADAPTER_TYPE_SPECS[adapterType];
	if (!spec) {
		return undefined;
	}
	return spec.bindings.find((b) => b.configKey === configKey);
}

// =============================================================================
// CONFIG PATH UTILITIES
// =============================================================================

/**
 * Parse a config key path into segments
 *
 * @param configKey - Config key path (e.g., "auth.oauth2.clientId")
 * @returns Array of path segments (e.g., ["auth", "oauth2", "clientId"])
 */
export function parseConfigKeyPath(configKey: string): string[] {
	return configKey.split(".");
}

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * True for a dotted-path segment that would let a path setter reach
 * `Object.prototype` (prototype pollution). Path setters fed by tenant-authored
 * config or mappings must refuse such paths.
 */
export function isUnsafePathSegment(segment: string): boolean {
	return UNSAFE_PATH_SEGMENTS.has(segment);
}

/**
 * Set a nested value in a config object using a config key path
 * Creates intermediate objects as needed.
 *
 * @param config - Config object to mutate
 * @param configKey - Config key path (e.g., "auth.token")
 * @param value - Value to set
 *
 * @example
 * const config = {};
 * setByPath(config, "auth.oauth2.clientId", "abc123");
 * // Result: { auth: { oauth2: { clientId: "abc123" } } }
 */
export function setByPath(
	config: Record<string, unknown>,
	configKey: string,
	value: unknown,
): void {
	const path = parseConfigKeyPath(configKey);
	if (path.some(isUnsafePathSegment)) {
		throw new Error(`Unsafe config key path: ${configKey}`);
	}
	let current = config;

	// Navigate/create nested objects
	for (let i = 0; i < path.length - 1; i++) {
		const segment = path[i];
		if (!segment) continue;

		if (
			!(segment in current) ||
			typeof current[segment] !== "object" ||
			current[segment] === null
		) {
			current[segment] = {};
		}
		current = current[segment] as Record<string, unknown>;
	}

	// Set final value
	const finalKey = path[path.length - 1];
	if (finalKey) {
		current[finalKey] = value;
	}
}
