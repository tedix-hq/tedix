import type { OsAppStarterApp } from "@tedix/api-contract/utils/os-app-starter";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { z } from "zod";

const SampleSchema = z.object({
	firstStep: z.string().trim().min(1).max(300),
	settings: z.record(z.string(), z.unknown()).optional(),
	reads: z.record(z.string(), z.unknown()).optional(),
	people: z
		.array(z.object({ value: z.string(), label: z.string() }))
		.optional(),
	sheets: z
		.record(
			z.string(),
			z.object({
				name: z.string(),
				columns: z.array(z.string()),
				rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
			}),
		)
		.optional(),
});

/** Optional fictional data shipped with the blueprint, never a workspace binding. */
export function appStarterSample(files: OsAppStarterApp["files"]) {
	try {
		const parsed = SampleSchema.safeParse(
			JSON.parse(files?.["preview.json"] ?? "null"),
		);
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}

export function appStarterSampleSheet({
	name,
	columns,
	rows,
}: NonNullable<z.infer<typeof SampleSchema>["sheets"]>[string]) {
	const content = { kind: "sheet" as const, columns, rows };
	const workbook = workbookFromProjection(content);
	workbook.sheets[0]!.name = name;
	return { ...content, workbook };
}
