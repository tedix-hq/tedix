import * as z from "zod";
import { type JsonValue, JsonValueSchema } from "./common";

/** Structured JSON object bounded for Worker validation and D1 persistence. */
export const BoundedJsonObjectSchema = z
	.record(z.string().max(200), JsonValueSchema)
	.superRefine((value, context) => {
		let keys = 0,
			nodes = 0;
		const depths = new WeakMap<object, number>([[value, 0]]);
		let exceeded = "";
		const fail = (limit: string): never => {
			exceeded = limit;
			throw new Error(limit);
		};
		try {
			const json = JSON.stringify(value, function (key, child) {
				const depth = (depths.get(this) ?? 0) + 1;
				if (++nodes > 2_048) fail("2048 nodes");
				if (depth > 8) fail("depth 8");
				if (key.length > 200) fail("key length 200");
				if (key && !Array.isArray(this) && ++keys > 256) fail("256 keys");
				if (child && typeof child === "object") depths.set(child, depth);
				if (
					child !== null &&
					!["object", "string", "boolean", "number"].includes(typeof child)
				)
					fail("unsupported value");
				if (typeof child === "number" && !Number.isFinite(child))
					fail("unsupported value");
				return child;
			});
			if (new TextEncoder().encode(json).byteLength > 32_768)
				fail("32768 bytes");
		} catch {
			context.addIssue({
				code: "custom",
				message: `JSON exceeds input budget (${exceeded || "unsupported value"})`,
			});
		}
	}) as z.ZodType<Record<string, JsonValue>>;
