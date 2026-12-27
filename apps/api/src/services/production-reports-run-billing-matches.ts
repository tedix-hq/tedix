import {
	OsGadgetManifestSchema,
	type OsGadgetExportDescriptor,
} from "@tedix/api-contract/schemas/os-gadgets";
import { withoutRunFigures } from "@tedix/api-contract/utils/run-billing-figures";
import { getRunArtifact } from "@tedix/db/queries/artifact-reads";
import {
	readDeclaredExportCandidatesForReport,
	readStoredRunResultsForReport,
} from "@tedix/db/queries/run-result-and-export-report";
import { exportWithoutBillingFigures } from "../lib/skill-export-billing-figures";
import {
	extractMediaBytes,
	MAX_GADGET_EXPORT_ARTIFACT_BYTES,
	MAX_GADGET_EXPORT_DECODED_BYTES,
} from "../lib/skill-media-url";
import type { BaseContext } from "../rpc/context";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

const RESULTS = "results:";
const EXPORTS = "exports:";

type ExportCheck = "matches" | "clear" | "nonText" | "unreadable";

async function checkExport(
	context: BaseContext,
	organizationId: string,
	runId: string,
	descriptor: OsGadgetExportDescriptor,
): Promise<ExportCheck> {
	try {
		const artifact = await getRunArtifact(
			context.db,
			{ organizationId },
			runId,
			descriptor.artifactPath,
		);
		if (
			!artifact ||
			artifact.outcome !== "success" ||
			artifact.sizeBytes > MAX_GADGET_EXPORT_ARTIFACT_BYTES
		)
			return "unreadable";

		let content = artifact.contentInline;
		if (content === null && artifact.contentR2Key) {
			const stored = await context.env.SKILL_ARTIFACTS?.get(
				artifact.contentR2Key,
			);
			if (stored && stored.size <= MAX_GADGET_EXPORT_ARTIFACT_BYTES)
				content = await stored.text();
		}
		const media = content === null ? null : extractMediaBytes(content);
		if (
			!media ||
			media.mimeType.toLowerCase() !== descriptor.mimeType.toLowerCase() ||
			media.bytes.byteLength > MAX_GADGET_EXPORT_DECODED_BYTES
		)
			return "unreadable";

		const filtered = exportWithoutBillingFigures(media.bytes);
		if (filtered === null) return "nonText";
		return filtered === media.bytes ? "clear" : "matches";
	} catch {
		// Storage and parse errors can carry private values. Report only the count.
		return "unreadable";
	}
}

function declaredExports(manifest: string | null) {
	if (manifest === null) return null;
	try {
		const parsed = OsGadgetManifestSchema.safeParse(JSON.parse(manifest));
		return parsed.success ? (parsed.data.exports ?? []) : null;
	} catch {
		return null;
	}
}

export async function runResultAndExportBillingMatches({
	context,
	cursor = RESULTS,
	deadline,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	if (!/^(?:results|exports):[a-zA-Z0-9_-]*$/.test(cursor))
		throw new Error("Invalid report cursor");
	if (cursor.startsWith(RESULTS)) {
		let after = cursor.slice(RESULTS.length) || undefined;
		let read = 0;
		let matches = 0;
		let nextCursor = cursor;
		// Leave time to emit the receipt and return the last fully counted batch.
		while (Date.now() < deadline - 1_000) {
			const batch = await readStoredRunResultsForReport(
				context.db,
				after,
				deadline - 500,
			);
			const last = batch.at(-1);
			if (!last) {
				nextCursor = EXPORTS;
				break;
			}
			read += batch.length;
			matches += batch.filter(
				({ result }) => withoutRunFigures(result) !== result,
			).length;
			after = last.id;
			nextCursor = RESULTS + after;
		}
		return {
			rows: [
				{
					location: "skill_runs.result",
					read,
					matches,
				},
			],
			complete: false,
			nextCursor,
			store: "postgres",
		};
	}

	const executions = await readDeclaredExportCandidatesForReport(
		context.db,
		cursor.slice(EXPORTS.length) || undefined,
		deadline,
	);
	const totals = { matches: 0, clear: 0, nonText: 0, unreadable: 0 };
	let unreadableRevisions = 0;
	let nextCursor = executions.length ? cursor : null;
	for (const { id, organizationId, runId, manifest } of executions) {
		if (Date.now() >= deadline - 1_000) break;
		const exports = declaredExports(manifest);
		if (exports === null || runId === null) {
			unreadableRevisions++;
		} else {
			for (const descriptor of exports)
				totals[await checkExport(context, organizationId, runId, descriptor)]++;
		}
		nextCursor = EXPORTS + id;
	}
	return {
		rows: [
			{
				location:
					"os_gadget_revisions.manifest exports → skill_run_artifacts / SKILL_ARTIFACTS",
				...totals,
				unreadableRevisions,
			},
		],
		complete: nextCursor === null,
		nextCursor,
		store: "postgres",
	};
}
