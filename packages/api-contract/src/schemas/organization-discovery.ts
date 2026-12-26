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

const itemKey = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);

/** Public notices and pages the Company Agent may attach to its answers. */
export const CompanyAgentMessageContentSchema = z.strictObject({
	disclosures: z
		.record(
			itemKey,
			z.strictObject({
				text: z.string().trim().min(1).max(2000),
				/** Sent with every answer instead of only when the agent picks it. */
				always: z.boolean().optional(),
			}),
		)
		.refine((items) => Object.keys(items).length <= 50)
		.optional(),
	links: z
		.record(
			itemKey,
			z.strictObject({
				url: DiscoveryHttpsUrlSchema,
				title: z.string().trim().min(1).max(200),
			}),
		)
		.refine((items) => Object.keys(items).length <= 50)
		.optional(),
});
export type CompanyAgentMessageContent = z.infer<
	typeof CompanyAgentMessageContentSchema
>;

/** Tools a personal agent may use only after its user approved the exact terms. */
const PersonalAgentOperationsConfigSchema = z.strictObject({
	/** The tedi whose approval history holds these approvals. */
	tediId: z.uuid(),
	tools: z
		.record(
			z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
			z.strictObject({
				/** What the tool does, in words the user can decide from. */
				action: z.string().trim().min(1).max(500),
				expiresInSeconds: z.number().int().min(60).max(86400).optional(),
				/**
				 * The system behind the tool returns its first result when it gets
				 * the same Idempotency-Key again, so Tedix may resend an action whose
				 * outcome it never learned. Absent means Tedix never resends it.
				 */
				repeatSafe: z.boolean().optional(),
			}),
		)
		.refine((tools) => {
			const count = Object.keys(tools).length;
			return count >= 1 && count <= 50;
		}, "List between 1 and 50 tools"),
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
				messageContent: CompanyAgentMessageContentSchema.optional(),
				handoff: z
					.strictObject({
						userId: z.string().min(1).max(512),
						projectId: z.uuid(),
					})
					.optional(),
			})
			.optional(),
		operations: PersonalAgentOperationsConfigSchema.optional(),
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

const extensionVersions = <Version extends string>(version: Version) =>
	z.array(z.object({ version: z.literal(version) })).min(1);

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
	extensions: z
		.object({
			operations: extensionVersions("3").optional(),
			disclosures: extensionVersions("1").optional(),
			links: extensionVersions("1").optional(),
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
