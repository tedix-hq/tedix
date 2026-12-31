import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import type {
	CardReviewSource,
	FactoryWeightProposal,
} from "@tedix/api-contract/schemas/os-card-review";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	cellText,
	columnIndex,
	rowWrite,
} from "@tedix/api-contract/utils/card-review-sheet";
import { applySheetRange } from "@tedix/api-contract/utils/sheet-range";
import type { DbClient } from "@tedix/db/client";
import {
	createOsGadgetRevision,
	getOsGadgetCode,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	saveOutputRevision,
	readActiveSheet,
} from "../services/workspace-output-revisions";
import {
	manifestWithWeights,
	type WeightUnit,
} from "./factory-weight-manifest";

const JOB_ACTOR = "factory-weight-update";
const EMPTY_ACCESS_ENVELOPE = JSON.stringify({ version: 1, sources: [] });

async function rulesSheet(
	db: DbClient,
	organizationId: string,
	source: CardReviewSource,
) {
	if (!source.rules) return null;
	const sheet = await readActiveSheet(db, {
		organizationId,
		workspaceId: source.workspaceId,
		title: source.rules.sheetTitle,
	});
	if (!sheet) return null;
	let revisionContent: unknown;
	try {
		revisionContent = JSON.parse(sheet.revision.content);
	} catch {
		return null;
	}
	const content = OsOutputContentSchema.safeParse(revisionContent);
	if (!content.success || content.data.kind !== "sheet") return null;
	return { sheet, content: content.data, rules: source.rules };
}

/** The rules row status for a proposal's rule id, lowercased; "" when absent. */
export async function ruleStatus(
	db: DbClient,
	organizationId: string,
	source: CardReviewSource,
	ruleId: string,
) {
	const found = await rulesSheet(db, organizationId, source);
	if (!found) return "";
	const { content, rules } = found;
	const id = columnIndex(content.columns, rules.idColumn);
	const status = columnIndex(content.columns, rules.statusColumn);
	if (id < 0 || status < 0) return "";
	const row = content.rows.find((cells) => cellText(cells[id]) === ruleId);
	return row ? cellText(row[status]).toLowerCase() : "";
}

/** Append the proposal as a proposed rule; false when the sheet cannot take it. */
export async function proposeRule(
	db: DbClient,
	organizationId: string,
	source: CardReviewSource,
	ruleId: string,
	text: string,
) {
	const found = await rulesSheet(db, organizationId, source);
	if (!found) return false;
	const { sheet, content, rules } = found;
	const body = { columns: content.columns, rows: content.rows };
	let range: ReturnType<typeof rowWrite>;
	try {
		range = rowWrite(body, content.rows.length, {
			[rules.idColumn]: ruleId,
			[rules.textColumn]: text,
			[rules.statusColumn]: "proposed",
		});
	} catch {
		return false;
	}
	const next = OsOutputContentSchema.safeParse(
		applySheetRange(
			content,
			content.rows.length,
			range.startColumn,
			range.cells,
		),
	);
	if (!next.success) return false;
	const result = await saveOutputRevision(db, {
		id: crypto.randomUUID(),
		organizationId,
		outputId: sheet.output.id,
		content: JSON.stringify(next.data),
		note: `Weekly weight proposal ${ruleId} for ${source.label}`,
		createdByKind: "service",
		createdById: JOB_ACTOR,
		accessEnvelope: EMPTY_ACCESS_ENVELOPE,
		expectedRevision: sheet.revision.revision,
	});
	return result.ok;
}

/** Write accepted weights into every enforce app source of this factory. */
export async function applyProposal(
	db: DbClient,
	units: readonly WeightUnit[],
	proposal: FactoryWeightProposal,
) {
	const enforce = units.filter(
		(unit) => unit.source.scoring?.weightUpdate?.mode === "enforce",
	);
	const byGadget = new Map<string, WeightUnit[]>();
	for (const unit of enforce)
		byGadget.set(unit.gadgetId, [...(byGadget.get(unit.gadgetId) ?? []), unit]);
	const appliedTo: { gadgetId: string; revision: number }[] = [];
	for (const [gadgetId, own] of byGadget) {
		const first = own[0]!;
		const manifest = manifestWithWeights(first.manifest, own, proposal);
		if (!manifest) return { status: "stale" as const, appliedTo };
		const runtime = manifest.entry === APP_RUNTIME_ENTRY;
		const code =
			runtime && first.revisionId
				? await getOsGadgetCode(db, {
						organizationId: first.organizationId,
						revisionId: first.revisionId,
					})
				: undefined;
		if (runtime && !code) return { status: "stale" as const, appliedTo };
		const result = await createOsGadgetRevision(db, {
			code: code && { files: code.files, codeLength: code.codeLength },
			id: crypto.randomUUID(),
			organizationId: first.organizationId,
			gadgetId,
			manifest: JSON.stringify(manifest),
			sourceArtifactRef: `factory-weights:${proposal.id}`,
			note: "Updated how cards are scored, from an approved proposal.",
			createdByKind: "service",
			createdById: JOB_ACTOR,
			expectedRevision: first.revision,
		});
		if (!result.ok) return { status: "stale" as const, appliedTo };
		appliedTo.push({ gadgetId, revision: result.revision.revision });
	}
	return {
		status: appliedTo.length > 0 ? ("applied" as const) : ("stale" as const),
		appliedTo,
	};
}
