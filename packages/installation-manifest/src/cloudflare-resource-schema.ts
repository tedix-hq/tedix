import * as z from "zod";
import { CoordinateSchema } from "./coordinate-schema";
import {
	IdentifierSchema,
	NonEmptyStringSchema,
	RequirementSchema,
} from "./schema-primitives";

const resourceBase = {
	id: IdentifierSchema,
	provisioning: z.enum(["create", "adopt"]),
	requirement: RequirementSchema,
};

export const CloudflareResourceSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		...resourceBase,
		kind: z.literal("d1"),
		databaseId: CoordinateSchema,
		databaseName: NonEmptyStringSchema,
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("r2"),
		bucketName: CoordinateSchema,
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("kv"),
		namespaceId: CoordinateSchema,
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("durable-object"),
		className: NonEmptyStringSchema,
		scriptName: CoordinateSchema,
		storage: z.enum(["sqlite", "kv"]),
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("workflow"),
		className: NonEmptyStringSchema,
		workflowName: CoordinateSchema,
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("queue"),
		queueName: CoordinateSchema,
		delivery: z.enum(["at-least-once"]),
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("service"),
		serviceName: CoordinateSchema,
		environment: NonEmptyStringSchema.optional(),
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("browser"),
		account: IdentifierSchema,
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("ai"),
		account: IdentifierSchema,
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("vectorize"),
		indexName: CoordinateSchema,
		dimensions: z.number().int().positive(),
		metric: z.enum(["cosine", "euclidean", "dot-product"]),
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("hyperdrive"),
		configurationId: CoordinateSchema,
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("container"),
		containerName: CoordinateSchema,
		className: NonEmptyStringSchema,
		image: NonEmptyStringSchema,
	}),
	z.strictObject({
		...resourceBase,
		kind: z.literal("assets"),
		directory: NonEmptyStringSchema,
		runWorkerFirst: z.boolean(),
	}),
]);

export type CloudflareResource = z.infer<typeof CloudflareResourceSchema>;
