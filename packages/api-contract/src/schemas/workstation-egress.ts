import * as z from "zod";

export const WORKSTATION_EGRESS_LOGGING_MODE_VALUES = [
	"all",
	"deny_only",
] as const;
export const WorkstationEgressLoggingModeSchema = z.enum(
	WORKSTATION_EGRESS_LOGGING_MODE_VALUES,
);
export type WorkstationEgressLoggingMode = z.infer<
	typeof WorkstationEgressLoggingModeSchema
>;

export const WorkstationEgressHostPatternSchema = z.string().trim().min(1);
export const WorkstationEgressHeaderNameSchema = z
	.string()
	.trim()
	.regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/)
	.refine((value) => {
		const lower = value.toLowerCase();
		return (
			![
				"connection",
				"content-length",
				"host",
				"proxy-authorization",
				"te",
				"trailer",
				"transfer-encoding",
				"upgrade",
			].includes(lower) &&
			!lower.startsWith("cf-") &&
			!lower.startsWith("x-tedix-")
		);
	});

export const WorkstationEgressHeaderInjectionRuleSchema = z.object({
	hosts: z.array(WorkstationEgressHostPatternSchema).min(1),
	header: WorkstationEgressHeaderNameSchema,
	value: z.object({
		secretRef: z.string().trim().min(1),
		prefix: z.string().optional(),
		suffix: z.string().optional(),
	}),
});
export type WorkstationEgressHeaderInjectionRule = z.input<
	typeof WorkstationEgressHeaderInjectionRuleSchema
>;

export const WorkstationEgressPolicySchema = z.object({
	allowedHosts: z.array(WorkstationEgressHostPatternSchema).optional(),
	deniedHosts: z.array(WorkstationEgressHostPatternSchema).optional(),
	injectHeaders: z.array(WorkstationEgressHeaderInjectionRuleSchema).optional(),
	artifactsRepository: z
		.object({
			host: z.string().regex(/^[a-f0-9]{32}\.artifacts\.cloudflare\.net$/),
			path: z
				.string()
				.regex(/^\/git\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*\.git$/),
		})
		.optional(),
	loggingMode: WorkstationEgressLoggingModeSchema.default("deny_only"),
});
export type WorkstationEgressPolicy = z.input<
	typeof WorkstationEgressPolicySchema
>;
