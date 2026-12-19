import * as z from "zod";
import { IdentifierSchema, NonEmptyStringSchema } from "./schema-primitives";

export const CoordinateSchema = z.discriminatedUnion("state", [
	z.strictObject({
		state: z.literal("resolved"),
		value: NonEmptyStringSchema,
	}),
	z.strictObject({
		state: z.literal("unresolved"),
		key: IdentifierSchema,
		reason: NonEmptyStringSchema,
	}),
]);

export type Coordinate = z.infer<typeof CoordinateSchema>;
