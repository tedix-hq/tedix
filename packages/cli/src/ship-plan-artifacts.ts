import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as z from "zod";

const FullSha = z.string().regex(/^[0-9a-f]{40}$/);
const SHIP_PLAN_MAX_BYTES = 4 * 1024 * 1024;

export const ShipRunSchema = z.object({
	id: z.number().int().positive(),
	name: z.string(),
	status: z.string(),
	conclusion: z.string().nullable(),
	head_branch: z.string(),
	head_sha: FullSha,
});
export type ShipRun = z.infer<typeof ShipRunSchema>;

/** The id of the target repository's Ship workflow, when it has one. */
export async function shipWorkflowId(
	target: string,
	api: (path: string) => Promise<unknown>,
): Promise<number | undefined> {
	const { workflows } = z
		.object({
			workflows: z.array(
				z.object({ id: z.number().int().positive(), name: z.string() }),
			),
		})
		.parse(await api(`repos/${target}/actions/workflows?per_page=100`));
	return workflows.find((workflow) => workflow.name === "Ship")?.id;
}

export async function readShipRuns(
	shipRepo: string,
	workflowId: number,
	api: (path: string) => Promise<unknown>,
	{ limit, status }: { limit: number; status?: "success" },
): Promise<ShipRun[]> {
	const query = new URLSearchParams({ branch: "main" });
	if (status) query.set("status", status);
	query.set("per_page", String(limit));
	return z
		.object({ workflow_runs: z.array(ShipRunSchema) })
		.parse(
			await api(
				`repos/${shipRepo}/actions/workflows/${workflowId}/runs?${query}`,
			),
		).workflow_runs;
}

export const ghApiBytes = async (
	path: string,
	options?: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
): Promise<Uint8Array> =>
	(
		await promisify(execFile)("gh", ["api", path], {
			...options,
			encoding: "buffer",
			timeout: 30_000,
			maxBuffer: SHIP_PLAN_MAX_BYTES,
		})
	).stdout;

const ShipPlanArtifactSchema = z.object({
	id: z.number().int().positive(),
	name: z.string(),
	expired: z.boolean().optional(),
	size_in_bytes: z.number().int().nonnegative(),
});

export const ShipPlanLagSchema = z.object({
	surface: z.string().min(1),
	deployedSha: z.string().nullable().optional(),
	commitsBehind: z.number().int().nonnegative().nullable().optional(),
	unreadable: z.string().nullable().optional(),
	contractsBehind: z.array(z.string()).optional(),
	owed: z
		.array(
			z.object({
				sha: z.string(),
				subject: z.string().optional(),
				why: z.string().optional(),
			}),
		)
		.optional(),
});

const ShipPlanSchema = z.object({
	head: FullSha,
	measuredAt: z.string().optional(),
	lags: z.array(ShipPlanLagSchema),
});
export type ShipPlan = z.infer<typeof ShipPlanSchema>;

async function readZipEntryText(
	bytes: Uint8Array,
	entry: string,
): Promise<string | undefined> {
	const dir = mkdtempSync(join(tmpdir(), "tedix-ship-plan-"));
	try {
		const archive = join(dir, "plan.zip");
		writeFileSync(archive, bytes);
		const { stdout } = await promisify(execFile)(
			"unzip",
			["-p", archive, entry],
			{
				encoding: "utf8",
				timeout: 5_000,
				maxBuffer: SHIP_PLAN_MAX_BYTES,
			},
		);
		return stdout;
	} catch {
		return undefined;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * The ship-plan a Ship run uploaded: undefined when it has none (yet), null
 * when its artifact cannot be read.
 */
export async function readRunPlan(
	shipRepo: string,
	runId: number,
	api: (path: string) => Promise<unknown>,
	readApiBytes: (path: string) => Promise<Uint8Array>,
): Promise<ShipPlan | null | undefined> {
	let artifacts: z.infer<typeof ShipPlanArtifactSchema>[];
	try {
		artifacts = z
			.object({ artifacts: z.array(ShipPlanArtifactSchema) })
			.parse(
				await api(
					`repos/${shipRepo}/actions/runs/${runId}/artifacts?name=ship-plan&per_page=10`,
				),
			).artifacts;
	} catch {
		return undefined;
	}
	const artifact = artifacts.find(
		(item) =>
			item.name === "ship-plan" &&
			!item.expired &&
			item.size_in_bytes > 0 &&
			item.size_in_bytes <= SHIP_PLAN_MAX_BYTES,
	);
	if (!artifact) return undefined;
	let rawPlan: string | undefined;
	try {
		const bytes = await readApiBytes(
			`repos/${shipRepo}/actions/artifacts/${artifact.id}/zip`,
		);
		rawPlan = await readZipEntryText(bytes, "lag.json");
	} catch {
		rawPlan = undefined;
	}
	if (!rawPlan) return null;
	try {
		const parsed = ShipPlanSchema.safeParse(JSON.parse(rawPlan));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

const ShipSurfacesSchema = z.object({
	bootstrap: z
		.object({
			publicBootstrapCommit: z.string().optional(),
			privateShas: z.array(z.string()).optional(),
			rewrittenShas: z.record(z.string(), z.string()).optional(),
		})
		.optional(),
	surfaces: z.record(
		z.string(),
		z.object({
			paths: z.array(z.string()),
			health: z.string().optional(),
			shaField: z.string().optional(),
		}),
	),
});
export type ShipSurfaces = z.infer<typeof ShipSurfacesSchema>;

/** Ship's surface list on the ship repository's main: health URLs and input paths. */
export async function readShipSurfaces(
	shipRepo: string,
	api: (path: string) => Promise<unknown>,
): Promise<ShipSurfaces> {
	const file = z
		.object({ content: z.string(), encoding: z.literal("base64") })
		.parse(
			await api(
				`repos/${shipRepo}/contents/configuration/surfaces.json?ref=main`,
			),
		);
	return ShipSurfacesSchema.parse(
		JSON.parse(Buffer.from(file.content, "base64").toString("utf8")),
	);
}
