import * as z from "zod";
import { GetResponseSchema } from "./cms-proxy-shared-schemas";

const PluginSchema = z
	.object({
		id: z.string(),
		name: z.string().optional(),
		version: z.string().optional(),
		source: z.string().optional(),
		status: z.string().optional(),
		enabled: z.boolean().optional(),
		requires: z.record(z.string(), z.unknown()).optional(),
		compatibility: z.record(z.string(), z.unknown()).optional(),
		envCompatibility: z.record(z.string(), z.unknown()).optional(),
		artifacts: z.record(z.string(), z.unknown()).optional(),
		sections: z.record(z.string(), z.unknown()).optional(),
		sbom: z.record(z.string(), z.unknown()).optional(),
	})
	.catchall(z.unknown());

// Emdash omits secret values from `values` and reports only their presence.
const PluginSettingsSchema = z.object({
	success: z.literal(true),
	data: z.object({
		schema: z.record(
			z.string(),
			z.object({ type: z.string() }).catchall(z.unknown()),
		),
		values: z.record(z.string(), z.unknown()),
		secretsSet: z.record(z.string(), z.boolean()),
	}),
});

export const CMS_PROXY_THEME_SCHEMAS = {
	registry_status: {
		input: z.object({}),
		output: z.object({
			registry: z.object({
				installationState: z.literal("unverified"),
				reason: z.string(),
				policy: z.string(),
				manifestVisible: z.boolean(),
				manifestError: z.string().optional(),
			}),
			plugins: z.object({
				total: z.number().int(),
				bySource: z.record(z.string(), z.number().int()),
				byStatus: z.record(z.string(), z.number().int()),
				registryInstalled: z.number().int(),
				registrySignals: z.object({
					withRequires: z.number().int(),
					withArtifacts: z.number().int(),
					withProfileSections: z.number().int(),
					withSbom: z.number().int(),
					withCompatibilityWarnings: z.number().int(),
				}),
				items: z.array(PluginSchema),
			}),
			updates: z.object({
				total: z.number().int(),
				items: z.array(PluginSchema),
				registrySignals: z.object({
					withRequires: z.number().int(),
					withArtifacts: z.number().int(),
					withProfileSections: z.number().int(),
					withSbom: z.number().int(),
					withCompatibilityWarnings: z.number().int(),
				}),
				warning: z.string().optional(),
			}),
		}),
	},
	plugin_list: {
		input: z.object({
			source: z.enum(["config", "marketplace", "registry"]).optional(),
			status: z.enum(["active", "inactive"]).optional(),
		}),
		output: z.object({
			items: z.array(PluginSchema),
			summary: z.object({
				total: z.number().int(),
				bySource: z.record(z.string(), z.number().int()),
				byStatus: z.record(z.string(), z.number().int()),
				registrySignals: z.object({
					withRequires: z.number().int(),
					withArtifacts: z.number().int(),
					withProfileSections: z.number().int(),
					withSbom: z.number().int(),
					withCompatibilityWarnings: z.number().int(),
				}),
			}),
		}),
	},
	plugin_get: {
		input: z.object({
			id: z.string().describe("Plugin id"),
		}),
		output: GetResponseSchema(PluginSchema),
	},
	plugin_updates: {
		input: z.object({}),
		output: z
			.object({
				data: z
					.object({
						items: z.array(PluginSchema).optional(),
						warning: z.string().optional(),
					})
					.catchall(z.unknown())
					.optional(),
				items: z.array(PluginSchema).optional(),
				warning: z.string().optional(),
			})
			.catchall(z.unknown()),
	},
	plugin_enable: {
		input: z.object({ id: z.string().min(1).describe("Plugin ID") }),
		output: GetResponseSchema(PluginSchema),
	},
	plugin_disable: {
		input: z.object({ id: z.string().min(1).describe("Plugin ID") }),
		output: GetResponseSchema(PluginSchema),
	},
	set_plugin_mcp: {
		input: z.strictObject({
			id: z.literal("emdash-forms"),
			enabled: z.boolean(),
		}),
	},
	plugin_settings_get: {
		input: z.object({ id: z.string().min(1).describe("Plugin ID") }),
		output: PluginSettingsSchema,
	},
	plugin_settings_update: {
		input: z.object({
			id: z.string().min(1).describe("Plugin ID"),
			values: z
				.record(z.string(), z.unknown())
				.describe("Setting keys and new values"),
		}),
		output: PluginSettingsSchema,
	},
	plugin_verify: {
		input: z.object({
			did: z.string().regex(/^did:[a-z]+:/),
			slug: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
			version: z.string().optional(),
		}),
	},
	plugin_install: {
		input: z.object({
			did: z
				.string()
				.regex(/^did:[a-z]+:/)
				.describe("Publisher DID resolved from the registry aggregator"),
			slug: z
				.string()
				.regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/)
				.describe("Registry package slug"),
			version: z.string().optional().describe("Optional explicit version"),
			acknowledgedDeclaredAccess: z
				.unknown()
				.optional()
				.describe(
					"Declared access returned by plugin_verify and acknowledged by the operator",
				),
			acknowledgedMcpTools: z.unknown().optional(),
			acknowledgedPublicRoutes: z.unknown().optional(),
			acknowledgedProfileCid: z.string().min(1).max(256).optional(),
			acknowledgedReleaseCid: z.string().min(1).max(256).optional(),
		}),
	},
	plugin_update: {
		input: z.object({
			id: z.string().describe("Plugin id"),
			source: z
				.enum(["marketplace", "registry"])
				.default("registry")
				.describe("Plugin source update endpoint"),
			version: z.string().optional().describe("Target version"),
			confirmCapabilityChanges: z.boolean().optional(),
			confirmRouteVisibilityChanges: z.boolean().optional(),
		}),
	},
	plugin_uninstall: {
		input: z.object({
			id: z.string().describe("Plugin id"),
			source: z
				.enum(["marketplace", "registry"])
				.default("registry")
				.describe("Plugin source uninstall endpoint"),
			deleteData: z.boolean().optional(),
		}),
	},
} as const;
