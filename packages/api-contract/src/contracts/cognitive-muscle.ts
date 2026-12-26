import "../utils/mcp-route-meta";
import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { cognitiveRouter } from "@tedix/api-contract/contracts/cognitive";
import * as z from "zod";
import {
	MuscleMemoryKindSchema,
	MuscleMemorySchema,
} from "@tedix/api-contract/schemas/cognitive";
import { MuscleMemoryOriginSchema } from "@tedix/api-contract/schemas/knowledge-entry";
import { SkillPremortemGateShape } from "@tedix/api-contract/schemas/cognitive-skills";

export const muscleContract = cognitiveRouter("muscle").router({
	list: oc
		.route({
			description: "List the available muscle memories.",
			mcp: { tool: "list_muscle_memories", kind: "read" },
			method: "GET",
			path: "/muscle/list",
			tags: ["cognitive"],
		})
		.input(
			z.strictObject({
				tediId: z.string().optional(),
				kind: MuscleMemoryKindSchema.optional(),
				includeUnproven: z
					.boolean()
					.optional()
					.default(false)
					.describe(
						"Include unproven auto-crystallized entries. Defaults to false so recall surfaces curated/proven muscle memory instead of raw observation candidates.",
					),
				limit: z.number().int().min(1).max(200).optional(),
			}),
		)
		.output(z.object({ entries: z.array(MuscleMemorySchema) })),

	register: oc
		.route({
			description:
				"Register a reusable muscle memory for an execution pattern.",
			mcp: { tool: "register_muscle_memory", kind: "write" },
			method: "POST",
			path: "/muscle/register",
			tags: ["cognitive"],
		})
		.input(
			z.object({
				tediId: z.string().optional(),
				kind: MuscleMemoryKindSchema,
				name: z.string().min(1),
				description: z.string().optional(),
				r2Path: z.string().optional(),
				origin: MuscleMemoryOriginSchema,
				codeModule: z.string().optional(),
				allowedNamespaces: z
					.array(z.string().min(1))
					.min(1)
					.optional()
					.describe(
						"Caller-declared namespace allowlist for stored codeModule. A nonempty list is required when codeModule is present; registration does not validate live capability membership or execute the code.",
					),
			}),
		)
		.output(z.object({ entry: MuscleMemorySchema })),

	crystallize: oc
		.route({
			description:
				"Save a repeated execution pattern as a reusable muscle memory.",
			mcp: { tool: "crystallize_muscle_memory", kind: "write" },
			method: "POST",
			path: "/muscle/crystallize",
			tags: ["cognitive"],
		})
		.input(
			z.object({
				tediId: z.string().optional(),
				skillId: z
					.string()
					.describe(
						"Source skill entry ID (must belong to the caller's org and meet the proven muscle bar: ≥5 verified terminal workflow successes with no unrecovered failure)",
					),
				kind: MuscleMemoryKindSchema,
				name: z.string().min(1),
				description: z.string().optional(),
				r2Path: z.string().optional(),
				codeModule: z.string().optional(),
				allowedNamespaces: z
					.array(z.string().min(1))
					.min(1)
					.optional()
					.describe(
						"Namespace allowlist the stored codeModule may call. REQUIRED when codeModule is present.",
					),
				...SkillPremortemGateShape,
			}),
		)
		.output(z.object({ entry: MuscleMemorySchema })),

	usage: oc
		.route({
			description: "Record a use of a muscle memory and its outcome.",
			mcp: {
				hidden: true,
				retired: true,
				tool: "track_muscle_usage",
				kind: "write",
			},
			method: "POST",
			path: "/muscle/usage",
			tags: ["cognitive"],
		})
		.input(
			z.object({
				id: z.string(),
				success: z.boolean(),
			}),
		)
		.output(z.object({ success: z.boolean() })),
});
