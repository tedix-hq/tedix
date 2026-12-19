import type { Context } from "hono";
import type { AppEnv } from "../../../types";
import { ACTIVE_WORKSTATION_PROFILE_ID } from "./constants";
import type { JobObservationDiagnostics } from "./process-runtime";
import { r2PrefixForTedi } from "./shared";
import type { WorkstationProcessEvidence } from "./types";

export function workstationProcessArtifactRefs(
	c: Context<AppEnv>,
	processId: string,
) {
	const baseKey = `${r2PrefixForTedi(c)}/workstations/${ACTIVE_WORKSTATION_PROFILE_ID}/processes/${processId}/terminal`;
	const evidenceKey = `${baseKey}/evidence.json`;
	const stdoutKey = `${baseKey}/stdout.log`;
	const stderrKey = `${baseKey}/stderr.log`;
	const refForKey = (key: string) => `r2://${c.env.BACKUP_BUCKET_NAME}/${key}`;
	return {
		evidence: { key: evidenceKey, ref: refForKey(evidenceKey) },
		stdout: { key: stdoutKey, ref: refForKey(stdoutKey) },
		stderr: { key: stderrKey, ref: refForKey(stderrKey) },
		refs: [refForKey(evidenceKey), refForKey(stdoutKey), refForKey(stderrKey)],
	};
}

export async function readPersistedProcessEvidence(
	c: Context<AppEnv>,
	processId: string,
	diagnostics?: JobObservationDiagnostics,
): Promise<WorkstationProcessEvidence | null> {
	if (!c.env.TEDI_STORAGE || typeof c.env.TEDI_STORAGE.get !== "function") {
		if (diagnostics) diagnostics.retainedEvidence = "binding_unavailable";
		return null;
	}
	const artifacts = workstationProcessArtifactRefs(c, processId);
	if (diagnostics) diagnostics.retainedEvidence = "pending";
	try {
		const obj = await c.env.TEDI_STORAGE.get(artifacts.evidence.key);
		if (!obj) {
			if (diagnostics) diagnostics.retainedEvidence = "absent";
			return null;
		}
		const text = await obj.text();
		let parsed: WorkstationProcessEvidence;
		try {
			parsed = JSON.parse(text) as WorkstationProcessEvidence;
		} catch {
			if (diagnostics) diagnostics.retainedEvidence = "invalid";
			return null;
		}
		if (
			parsed === null ||
			typeof parsed !== "object" ||
			typeof parsed.processId !== "string" ||
			parsed.processId !== processId ||
			typeof parsed.workstationId !== "string" ||
			!parsed.workstationId ||
			!Array.isArray(parsed.artifactRefs) ||
			(!parsed.terminal && !parsed.canceled && !parsed.timedOut)
		) {
			if (diagnostics) diagnostics.retainedEvidence = "invalid";
			return null;
		}
		if (diagnostics) diagnostics.retainedEvidence = "valid";
		return parsed;
	} catch {
		if (diagnostics) diagnostics.retainedEvidence = "read_failed";
		return null;
	}
}

export async function readBoundedR2Text(
	bucket: R2Bucket,
	key: string,
	maxBytes: number,
): Promise<string> {
	try {
		const obj = await bucket.get(key);
		if (!obj) return "";
		const size = obj.size ?? 0;
		const offset = size > maxBytes ? size - maxBytes : 0;
		const slice =
			offset > 0
				? await bucket.get(key, { range: { offset, length: maxBytes } })
				: obj;
		if (!slice) return "";
		return await slice.text();
	} catch {
		return "";
	}
}
