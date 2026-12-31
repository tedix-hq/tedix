import { AppRuntimePublicOperationSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { z } from "zod";
import { CallNotApplied } from "./call-failure";

/**
 * What people can save, change or delete in an app, as the chat declares it.
 * Runs lists these calls first and Operations names them. Functions that only
 * load the page stay out: a declared read can leave no receipt, and a chat
 * does not decide what the audit record keeps.
 */
export const AppChangeOperationsSchema = z
	.array(
		AppRuntimePublicOperationSchema.omit({ outputSlot: true }).extend({
			description: z.string().trim().min(1).max(120),
			effect: z.enum(["write", "destructive"], {
				error:
					'must be "write" or "destructive"; leave out functions that only read',
			}),
		}),
	)
	.max(50)
	.refine(
		(operations) =>
			new Set(operations.map((operation) => operation.name)).size ===
			operations.length,
		"Operation names must be unique",
	);
export type AppChangeOperations = z.infer<typeof AppChangeOperationsSchema>;

type Declared = NonNullable<OsGadgetManifest["operations"]>;

/** The new list replaces the app's own changes; its reads and file steps stay. */
export function withChangeOperations(
	declared: Declared,
	changes: AppChangeOperations,
): Declared {
	const named = new Set(changes.map((operation) => operation.name));
	return [
		...declared.filter(
			(operation) =>
				!named.has(operation.name) &&
				(operation.effect === "read" || operation.outputSlot),
		),
		...changes,
	];
}

/** All code but the page's own file: server.js may import the others. */
function serverSource(files: Record<string, string>) {
	return Object.entries(files)
		.filter(([path]) => /\.[jt]s$/.test(path) && !path.startsWith("client."))
		.map(([, source]) => source)
		.join("\n");
}

/** Each declared change must name a function the server has. */
export function checkChangeOperations(
	files: Record<string, string>,
	changes: AppChangeOperations,
) {
	const source = serverSource(files);
	for (const { name } of changes) {
		if (!new RegExp(`\\b${name}\\s*[(=]`).test(source))
			throw new CallNotApplied(
				`operations: the server has no function named "${name}"`,
			);
	}
}

/** Whether the server keeps data between calls. */
export function savesData(files: Record<string, string>) {
	const source = serverSource(files);
	return /\bstorage\b/.test(source) && /\.put\s*\(/.test(source);
}
