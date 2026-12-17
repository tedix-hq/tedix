import * as z from "zod";
import { ToolAnnotationsSchema } from "./tool-policy-metadata";
import { ToolInputJsonSchemaSchema } from "./tools";

export const PLATFORM_CHECK_TOOL = {
	name: "verify_platform_check",
	endpoint: "dispatcherHealth/readPlatformCheckFixture",
} as const;

export const PlatformCheckInputSchema = z.strictObject({
	checkWorkItemId: z.uuid(),
	attemptId: z.uuid(),
});

export const PlatformCheckGrantSchema = z.strictObject({
	organizationId: z.string().min(1),
	checkWorkItemId: z.uuid(),
	checkWorkVersion: z.number().int().positive(),
	testOrganizationId: z.string().min(1),
	expiresAt: z.iso.datetime(),
});

export const PlatformCheckFixtureSchema = z.strictObject({
	auditId: z.string(),
	tools: z.array(
		z.strictObject({
			toolId: z.string(),
			inputSchema: ToolInputJsonSchemaSchema,
			annotations: ToolAnnotationsSchema.nullable(),
		}),
	),
	billing: z.strictObject({
		organizationId: z.string(),
		availableCount: z.number().int().nonnegative(),
		historyCount: z.number().int().nonnegative(),
	}),
});
