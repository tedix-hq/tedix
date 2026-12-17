import { getRunArtifact } from "@tedix/db/queries/artifact-reads";
import { validateArtifactPath } from "@tedix/db/queries/artifact-writes";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as z from "zod";
import type { AppEnv } from "../control-requests";
import { skillRuntimeDb } from "../db";
import { canonicalWorkflowRuntimeJson } from "../workflow-runtime-compatibility";

const snapshotLimit = 512 * 1024;
const artifactLimit = 8 * 1024 * 1024;
const targetSchema = z.object({
	organizationId: z.uuid(),
	tediId: z.uuid(),
	runId: z.uuid(),
	executionEpoch: z.number().int().nonnegative(),
	path: z.string().min(1).max(512),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const historyRequest = z.discriminatedUnion("operation", [
	targetSchema.extend({ operation: z.literal("inspect") }),
	targetSchema.extend({ operation: z.literal("copy"), sha256: digest }),
	targetSchema.extend({ operation: z.literal("read"), sha256: digest }),
	targetSchema.extend({
		operation: z.literal("restore"),
		sha256: digest,
		backup: z.string().max(snapshotLimit),
	}),
]);

/**
 * Shadow pilot with the source row still available as the authorization and
 * parity fence. It can be exercised on a local installation before enabling
 * a live writer that participates in the Database owner's deletion fences.
 */
export function registerHistoryPilot(app: Hono<AppEnv>) {
	app.post(
		"/history/pilot",
		async (c, next) => {
			if (
				c.env.ENVIRONMENT !== "development" ||
				!isServiceBinding(c.req.raw.headers)
			)
				return c.json({ error: "not_found" }, 404);
			await next();
		},
		bodyLimit({ maxSize: 2 * snapshotLimit + 4096 }),
		async (c) => {
			const parsed = historyRequest.safeParse(
				await c.req.json().catch(() => null),
			);
			if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
			const input = parsed.data;
			try {
				validateArtifactPath(input.path);
			} catch {
				return c.json({ error: "invalid_artifact_path" }, 400);
			}

			const db = skillRuntimeDb(c.env.DB);
			const run = await getSkillRun(
				db,
				input.runId,
				input.organizationId,
				"development",
			);
			if (!run || run.tediId !== input.tediId) {
				return c.json({ error: "not_found" }, 404);
			}
			if (
				run.executionEpoch !== input.executionEpoch ||
				!run.workflowRetiredAt ||
				!run.completedAt ||
				run.restartRequestedAt !== null ||
				!["completed", "failed", "canceled"].includes(run.status) ||
				/^REVOKED(?::|$)/.test(run.error ?? "")
			) {
				return c.json({ error: "run_not_eligible" }, 409);
			}
			const artifact = await getRunArtifact(
				db,
				{ organizationId: input.organizationId },
				run.id,
				input.path,
			);
			if (!artifact) return c.json({ error: "not_found" }, 404);

			// Only sealed artifact bodies qualify for this first migration.
			const bucket = c.env.SKILL_ARTIFACTS;
			if (
				artifact.contentR2Key !== `${run.id}/immutable/${artifact.id}` ||
				!digest.safeParse(artifact.sha256).success ||
				artifact.outcome === "pending" ||
				artifact.sizeBytes > artifactLimit
			) {
				return c.json({ error: "artifact_not_eligible" }, 409);
			}
			const object = await bucket.get(artifact.contentR2Key);
			if (
				!object ||
				object.size !== artifact.sizeBytes ||
				(await sha256Hex(await object.arrayBuffer())) !== artifact.sha256
			) {
				return c.json({ error: "artifact_body_mismatch" }, 409);
			}

			const source = canonicalWorkflowRuntimeJson({
				version: 1,
				run,
				artifact,
			});
			const size = new TextEncoder().encode(source).byteLength;
			if (size > snapshotLimit)
				return c.json({ error: "snapshot_too_large" }, 413);
			const sha256 = await sha256Hex(source);
			if (input.operation === "inspect") return c.json({ sha256 });
			if (input.sha256 !== sha256)
				return c.json({ error: "source_changed" }, 409);

			const key = `skill-run-history/v1/${run.runtimeEnvironment}/${run.organizationId}/${run.tediId}/${run.id}/${run.executionEpoch}/${sha256}.json`;
			if (input.operation === "copy" || input.operation === "restore") {
				const body = input.operation === "restore" ? input.backup : source;
				if (body !== source) return c.json({ error: "backup_mismatch" }, 409);
				await bucket.put(key, body, {
					sha256,
					onlyIf: { etagDoesNotMatch: "*" },
					httpMetadata: { contentType: "application/json" },
				});
			}
			const stored = await bucket.get(key);
			if (!stored) return c.json({ error: "not_copied" }, 404);
			const bytes = stored.size === size ? await stored.text() : null;
			if (bytes !== source) {
				return c.json({ error: "owner_copy_mismatch" }, 409);
			}
			return c.json(
				input.operation === "read" ? { sha256, backup: bytes } : { sha256 },
			);
		},
	);
}
