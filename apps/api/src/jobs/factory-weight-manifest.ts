import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import type {
	CardReviewSource,
	FactoryWeightProposal,
} from "@tedix/api-contract/schemas/os-card-review";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { factorySourcesFromManifest } from "@tedix/api-contract/utils/card-review-manifest";

type Manifest = Record<string, unknown> & {
	config?: Record<string, unknown>;
};
type SourcePath = "sources" | "factorySources";

export type WeightUnit = {
	organizationId: string;
	gadgetId: string;
	revision: number;
	revisionId?: string;
	manifest: Manifest;
	path: SourcePath;
	index: number;
	source: CardReviewSource;
};

/** One factory source across apps: its workspace and label name its verdicts. */
export function factoryKey(
	source: Pick<CardReviewSource, "workspaceId" | "label">,
) {
	return `${source.workspaceId}|${source.label}`;
}

/** Sources with a shadow or enforce weight update, one unit per app source. */
export function weightUnits(
	rows: readonly {
		gadget: { id: string; organizationId: string };
		revision: { id?: string; revision: number; manifest: string };
	}[],
): WeightUnit[] {
	return rows.flatMap((row) => {
		let manifest: Manifest;
		try {
			manifest = JSON.parse(row.revision.manifest) as Manifest;
		} catch {
			return [];
		}
		const found = factorySourcesFromManifest(manifest);
		if (!found) return [];
		return found.sources.flatMap((source, index) => {
			const mode = source.scoring?.weightUpdate?.mode;
			return mode === "shadow" || mode === "enforce"
				? [
						{
							organizationId: row.gadget.organizationId,
							gadgetId: row.gadget.id,
							revision: row.revision.revision,
							revisionId: row.revision.id,
							manifest,
							path: found.path,
							index,
							source,
						},
					]
				: [];
		});
	});
}

function sameWeights(
	a: Record<string, number> | undefined,
	b: Record<string, number> | undefined,
) {
	const left = a ?? {};
	const right = b ?? {};
	const names = new Set([...Object.keys(left), ...Object.keys(right)]);
	return [...names].every((name) => left[name] === right[name]);
}

function sameReviewerWeights(
	a: Record<string, Record<string, number>> | undefined,
	b: Record<string, Record<string, number>> | undefined,
) {
	const left = a ?? {};
	const right = b ?? {};
	const ids = new Set([...Object.keys(left), ...Object.keys(right)]);
	return [...ids].every((id) => sameWeights(left[id], right[id]));
}

/**
 * The app's manifest with the proposal's weights written into every source
 * of this factory, or null when a source's weights changed since the
 * proposal (it is stale) or the result is not a valid manifest.
 */
export function manifestWithWeights(
	manifest: Manifest,
	units: readonly WeightUnit[],
	proposal: FactoryWeightProposal,
): Manifest | null {
	const next = structuredClone(manifest);
	for (const unit of units) {
		const config =
			next.entry === APP_RUNTIME_ENTRY
				? (next.config?.settings as { workConfig?: Record<string, unknown> })
						?.workConfig
				: next.config;
		const list = config?.[unit.path];
		const raw = Array.isArray(list)
			? (list[unit.index] as Record<string, unknown> | undefined)
			: undefined;
		const scoring = raw?.scoring as Record<string, unknown> | undefined;
		if (!scoring) return null;
		if (
			!sameWeights(
				scoring.weights as Record<string, number> | undefined,
				proposal.previousWeights,
			) ||
			!sameReviewerWeights(
				scoring.reviewerWeights as
					| Record<string, Record<string, number>>
					| undefined,
				proposal.previousReviewerWeights,
			)
		)
			return null;
		scoring.weights = proposal.weights;
		if (Object.keys(proposal.reviewerWeights).length > 0)
			scoring.reviewerWeights = proposal.reviewerWeights;
		else delete scoring.reviewerWeights;
	}
	if (!OsGadgetManifestSchema.safeParse(next).success) return null;
	return factorySourcesFromManifest(next) ? next : null;
}
