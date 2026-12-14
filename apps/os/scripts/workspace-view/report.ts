import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";
import type { AgentBrowserGateway } from "../../src/auth/agent-browser-gateway";
import { readGateway } from "./gateway";

const baselineEvidence = z.object({
	data: z.array(
		z.object({
			id: z.uuid(),
			claimKey: z.string(),
			label: z.string().nullable().optional(),
			attemptId: z.uuid().nullable(),
			submittedAt: z.string(),
		}),
	),
});

const baselinePreview = z.object({
	status: z.string(),
	reason: z.string().optional(),
	digest: z.string().optional(),
	imageDataUrl: z
		.string()
		.regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/)
		.optional(),
});

/**
 * Saves the before-screenshots recorded on a Work Item (claim key ui_baseline,
 * or a label starting with "Before") so a Check can compare live pages with them.
 */
export async function saveBaselines(
	gateway: AgentBrowserGateway,
	authorization: string,
	agentSessionId: string,
	workItemId: string,
	dir: string,
) {
	const listed = await readGateway(
		gateway,
		authorization,
		`async () => await work.list_work_evidence(${JSON.stringify({ id: workItemId, limit: 100 })})`,
	);
	const rows = baselineEvidence
		.parse(listed.value)
		.data.filter(
			(row) =>
				row.claimKey === "ui_baseline" || /^before\b/i.test(row.label ?? ""),
		);
	await mkdir(dir, { recursive: true });
	const baselines = [];
	for (const row of rows) {
		const read = await readGateway(
			gateway,
			authorization,
			`async () => { const p = await work.preview_evidence(${JSON.stringify({ id: workItemId, evidenceId: row.id })}); return { status: p.status, reason: p.reason, digest: p.digest, imageDataUrl: p.imageDataUrl }; }`,
		);
		const preview = baselinePreview.parse(read.value);
		const image = preview.imageDataUrl?.match(
			/^data:image\/(\w+);base64,(.+)$/,
		);
		if (preview.status !== "available" || !image) {
			baselines.push({
				evidenceId: row.id,
				label: row.label ?? null,
				unavailable: preview.reason ?? preview.status,
			});
			continue;
		}
		const bytes = Buffer.from(image[2]!, "base64");
		const digest = createHash("sha256").update(bytes).digest("hex");
		if (digest !== preview.digest)
			throw new Error(`Baseline ${row.id} does not match its recorded digest.`);
		const name = (row.label ?? row.claimKey)
			.replace(/[^A-Za-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 60);
		const file = join(
			dir,
			`${row.id.slice(0, 8)}-${name || "baseline"}.${image[1] === "jpeg" ? "jpg" : image[1]}`,
		);
		await writeFile(file, bytes);
		baselines.push({
			evidenceId: row.id,
			label: row.label ?? null,
			attemptId: row.attemptId,
			submittedAt: row.submittedAt,
			file,
			digest,
			gatewayExecutionId: read.executionId,
		});
	}
	return {
		workItemId,
		agentSessionId,
		listExecutionId: listed.executionId,
		baselines,
	};
}
