import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { baseErrors } from "@tedix/api-contract/errors";
import * as z from "zod";

const base = oc.errors(baseErrors);

export function cognitiveRouter(tag: "knowledge" | "muscle" | "skills") {
	return base.route({ tags: [tag] });
}

// Keep the legacy validation and JSON Schema projection for these contract fields.
export const skillInputSchemaField = z
	.record(z.string(), z.unknown())
	.optional();
export const skillWorkshopChangeValue = z.unknown().optional();
