import * as z from "zod";

const DiscoveryHttpsUrlSchema = z
	.url({ protocol: /^https$/ })
	.refine((value) => {
		const url = new URL(value);
		return !url.username && !url.password && !url.hash;
	}, "Discovery URLs must not contain credentials or fragments");

export const PersonalAgentExcludedTaskSchema = z.object({
	task: z.string().min(1).max(200),
	alternative: z
		.object({
			instructions: z.string().min(1).max(2000),
		})
		.optional(),
});

export const PersonalAgentDiscoveryConfigSchema = z
	.strictObject({
		domain: z
			.string()
			.regex(
				/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i,
			),
		mcpUrl: DiscoveryHttpsUrlSchema,
		description: z.string().trim().min(1).max(500),
		allowedClientIds: z.array(DiscoveryHttpsUrlSchema).max(200).optional(),
		blockedClientIds: z.array(DiscoveryHttpsUrlSchema).max(200).optional(),
		requestsPerMinute: z.number().int().min(1).max(10000).optional(),
		directSignIn: z
			.strictObject({
				scopes: z
					.record(
						z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/),
						z.string().trim().min(1).max(280),
					)
					.refine((scopes) => {
						const count = Object.keys(scopes).length;
						return count >= 1 && count <= 20;
					}, "Configure between 1 and 20 scopes"),
			})
			.optional(),
		/**
		 * `allow` serves public-app calls that carry no Poppy headers as
		 * unidentified visitors, labelled in audit and tool-call records.
		 * Absent means refuse. A Poppy header that fails verification is
		 * always refused.
		 */
		unidentifiedVisitors: z.enum(["allow", "refuse"]).optional(),
		companyAgent: z
			.strictObject({
				tediId: z.uuid(),
				description: z.string().trim().min(1).max(500),
				publicInstructions: z.string().trim().min(1).max(16000),
				handoff: z
					.strictObject({
						userId: z.string().min(1).max(512),
						projectId: z.uuid(),
					})
					.optional(),
			})
			.optional(),
		interfaces: z
			.object({
				excludedTasks: z.array(PersonalAgentExcludedTaskSchema).max(200),
				feedback: z.boolean().optional(),
			})
			.optional(),
	})
	.refine(
		(config) =>
			!(config.interfaces || config.companyAgent) ||
			/^https:\/\/[^/?#]+\/mcp\/?$/.test(config.mcpUrl),
		"Interfaces require a query-free /mcp endpoint",
	);

const poppyScopeDiscovery = z.object({
	scopes: z.record(z.string(), z.string()).optional(),
	scope_hints: z
		.record(
			z.string(),
			z.object({
				changes: z.enum(["none", "reversible", "irreversible"]),
				personal_data: z.boolean(),
			}),
		)
		.optional(),
});

export const PersonalAgentDiscoverySchema = z.object({
	protocol_version: z.literal("1.0"),
	organization: z.object({ name: z.string().min(1), domain: z.string() }),
	auth: z.union([
		z.object({
			disabled: z.literal(true),
			issuer: DiscoveryHttpsUrlSchema.optional(),
			...poppyScopeDiscovery.shape,
		}),
		z.object({
			issuer: DiscoveryHttpsUrlSchema,
			...poppyScopeDiscovery.shape,
			scopes: z.record(z.string(), z.string()),
		}),
	]),
	tasks: z.object({ endpoint: DiscoveryHttpsUrlSchema }).optional(),
	agent: z
		.object({
			protocols: z
				.array(
					z.object({
						type: z.literal("poppy"),
						endpoint: DiscoveryHttpsUrlSchema,
						description: z.string().min(1),
					}),
				)
				.min(1),
		})
		.optional(),
	apis: z
		.array(
			z.object({
				type: z.literal("mcp"),
				url: DiscoveryHttpsUrlSchema,
				description: z.string().min(1),
			}),
		)
		.min(1),
});

export type PersonalAgentDiscovery = z.infer<
	typeof PersonalAgentDiscoverySchema
>;
