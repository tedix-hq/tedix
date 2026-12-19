import * as z from "zod";
import { JsonValueSchema } from "./common";

export const EmailAddressKindSchema = z.enum([
	"primary",
	"alias",
	"plus",
	"custom_domain",
]);
export const EmailAddressStatusSchema = z.enum([
	"active",
	"paused",
	"reserved",
]);

export const EmailAddressSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	tediId: z.string(),
	address: z.string(),
	localPart: z.string(),
	domain: z.string(),
	kind: EmailAddressKindSchema,
	status: EmailAddressStatusSchema,
	routingPolicy: z.record(z.string(), JsonValueSchema).nullable().optional(),
	createdBy: z.string().nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
