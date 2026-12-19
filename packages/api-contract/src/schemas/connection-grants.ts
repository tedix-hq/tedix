import * as z from "zod";
import { SuccessResponseSchema } from "./common";
import {
	ConnectionAllowedResourcesSchema,
	ConnectionConsumerGrantsSchema,
} from "./connection-credentials";
import { UncheckedConnectionSchema, UserConnectionSchema } from "./connections";
import {
	destructiveAuditReason,
	StatelessDestructiveConfirmationShape,
} from "./destructive-confirmation";

export const GetAllowedResourcesInputSchema = z.object({
	id: z.uuid().optional(),
	providerId: z.string().min(1).max(200),
});

export const SetAllowedResourcesInputSchema =
	GetAllowedResourcesInputSchema.extend({
		allowedResources: ConnectionAllowedResourcesSchema.nullable(),
	});

export const AllowedResourcesOutputSchema = z.object({
	allowedResources: ConnectionAllowedResourcesSchema.nullable(),
});

export const GetConsumerGrantsInputSchema = z.object({
	providerId: z.string().min(1).max(200),
	scope: z.enum(["tenant", "user"]).optional(),
	connectionInstanceId: z.uuid().optional(),
});

export const SetConsumerGrantsInputSchema = GetConsumerGrantsInputSchema.extend(
	{
		policy: ConnectionConsumerGrantsSchema,
	},
);

export const ConnectionGrantSuccessOutputSchema = SuccessResponseSchema.pick({
	success: true,
});

export const GetUserConnectionsInputSchema = z.object({}).optional();

export const GetUserConnectionsOutputSchema = z.object({
	data: z.array(UserConnectionSchema),
	unchecked: z.array(UncheckedConnectionSchema).optional(),
});

export const GetTediConnectionsInputSchema = z.object({
	tediId: z.uuid(),
});

export const GetTediConnectionsOutputSchema = z.object({
	data: z.array(UserConnectionSchema),
});

export const DisconnectProviderInputSchema = z.object({
	...StatelessDestructiveConfirmationShape,
	reason: destructiveAuditReason(
		"Audit reason for the confirmed provider disconnect",
	),
	appId: z.string().min(1),
	/** The exact credential scope to disconnect. */
	tokenScope: z.enum(["tenant", "user"]),
	connectionInstanceId: z.uuid().optional(),
});

export const DisconnectTediProviderInputSchema = z.object({
	...StatelessDestructiveConfirmationShape,
	reason: destructiveAuditReason(
		"Audit reason for the confirmed tedi provider disconnect",
	),
	tediId: z.uuid(),
	appId: z.string().min(1),
});

export const DisconnectProviderOutputSchema = z.object({
	success: z.literal(true),
	message: z.string(),
});
