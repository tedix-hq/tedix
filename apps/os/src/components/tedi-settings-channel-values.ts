import * as z from "zod";

export const dmPolicySchema = z.enum(["allowlist", "disabled", "open"]);

export const liveChannelsSchema = z.object({
	telegram: z.object({
		enabled: z.boolean(),
		botToken: z.string(),
		dmPolicy: dmPolicySchema,
		allowFrom: z.string(),
		groupPolicy: z.enum(["allowlist", "disabled", "open"]),
		groupAllowFrom: z.string(),
		requireMention: z.boolean(),
	}),
});

export type LiveChannelsValues = z.output<typeof liveChannelsSchema>;
export type ManagedChannel = keyof LiveChannelsValues;
