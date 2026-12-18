import type { SkillWorkflowArtifactSummary } from "@tedix/api-contract/schemas/skill-move-schemas";
import type { SkillRunArtifact } from "@tedix/db/schema/cognitive";

export interface ResolvedSkillRunArtifact {
	artifact: SkillRunArtifact;
	content: string | null;
}

export interface WorkflowInspectionContentLimits {
	maxAggregateBytes: number;
	maxArtifactBytes: number;
	maxR2Reads: number;
	r2Concurrency: number;
}

const WORKFLOW_INSPECTION_CONTENT_LIMITS: WorkflowInspectionContentLimits = {
	maxAggregateBytes: 8 * 1024 * 1024,
	maxArtifactBytes: 1024 * 1024,
	maxR2Reads: 128,
	r2Concurrency: 8,
};

interface ArtifactBody {
	size: number;
	text(): Promise<string>;
}

function isOperationalWorkflowArtifact(path: string): boolean {
	return (
		path.startsWith("steps/") ||
		/^epochs\/\d+\/steps\//.test(path) ||
		/^epochs\/\d+\/manifest\.json$/.test(path) ||
		/^epochs\/\d+\/manifests\/[a-f0-9]{64}\.json$/.test(path) ||
		path === "timeline.json" ||
		path === "manifest.json"
	);
}

/**
 * Resolve inspection content without allowing a large run to fan out an
 * unbounded number of R2 reads or materialize an unbounded response. Metadata
 * remains available for skipped artifacts; callers can fetch one exact path
 * with get_skill_run_artifact when its body exceeds this aggregate view.
 */
export async function resolveSkillRunArtifactContents(input: {
	artifacts: SkillRunArtifact[];
	includeArbitraryContent: boolean;
	loadR2?: (key: string) => Promise<ArtifactBody | null>;
	limits?: Partial<WorkflowInspectionContentLimits>;
}): Promise<{
	resolved: ResolvedSkillRunArtifact[];
	warnings: string[];
}> {
	const limits = {
		...WORKFLOW_INSPECTION_CONTENT_LIMITS,
		...input.limits,
	};
	let remainingBytes = limits.maxAggregateBytes;
	let r2Reads = 0;
	let nextIndex = 0;
	let oversized = 0;
	let overBudget = 0;
	let overR2ReadLimit = 0;
	let missingR2 = 0;
	let unavailableR2 = 0;
	const resolved = Array.from<ResolvedSkillRunArtifact>({
		length: input.artifacts.length,
	});

	const reserve = (size: number): boolean => {
		if (size > limits.maxArtifactBytes) {
			oversized++;
			return false;
		}
		if (size > remainingBytes) {
			overBudget++;
			return false;
		}
		remainingBytes -= size;
		return true;
	};

	const resolveOne = async (index: number) => {
		const artifact = input.artifacts[index]!;
		const withoutContent = { artifact, content: null };
		if (
			!isOperationalWorkflowArtifact(artifact.path) &&
			!input.includeArbitraryContent
		) {
			resolved[index] = withoutContent;
			return;
		}
		if (artifact.contentInline != null) {
			const contentSize = new TextEncoder().encode(
				artifact.contentInline,
			).byteLength;
			resolved[index] = reserve(contentSize)
				? { artifact, content: artifact.contentInline }
				: withoutContent;
			return;
		}
		if (!artifact.contentR2Key) {
			resolved[index] = withoutContent;
			return;
		}
		if (!input.loadR2) {
			unavailableR2++;
			resolved[index] = withoutContent;
			return;
		}
		if (r2Reads >= limits.maxR2Reads) {
			overR2ReadLimit++;
			resolved[index] = withoutContent;
			return;
		}
		r2Reads++;
		const object = await input.loadR2(artifact.contentR2Key);
		if (!object) {
			missingR2++;
			resolved[index] = withoutContent;
			return;
		}
		if (!reserve(object.size)) {
			resolved[index] = withoutContent;
			return;
		}
		resolved[index] = { artifact, content: await object.text() };
	};

	const worker = async () => {
		while (nextIndex < input.artifacts.length) {
			const index = nextIndex++;
			await resolveOne(index);
		}
	};
	await Promise.all(
		Array.from(
			{
				length: Math.min(
					Math.max(1, limits.r2Concurrency),
					input.artifacts.length,
				),
			},
			worker,
		),
	);

	const warnings: string[] = [];
	if (oversized > 0) {
		warnings.push(
			`${oversized} artifact body/bodies exceeded the ${limits.maxArtifactBytes}-byte inspection limit and were omitted; fetch an exact path with get_skill_run_artifact.`,
		);
	}
	if (overBudget > 0) {
		warnings.push(
			`${overBudget} artifact body/bodies were omitted after the ${limits.maxAggregateBytes}-byte aggregate inspection budget was exhausted.`,
		);
	}
	if (overR2ReadLimit > 0) {
		warnings.push(
			`${overR2ReadLimit} R2 artifact body/bodies were omitted after the ${limits.maxR2Reads}-read inspection limit was reached.`,
		);
	}
	if (missingR2 > 0) {
		warnings.push(
			`${missingR2} referenced artifact body/bodies were missing in R2.`,
		);
	}
	if (unavailableR2 > 0) {
		warnings.push(
			`${unavailableR2} R2 artifact body/bodies were unavailable because SKILL_ARTIFACTS is not configured.`,
		);
	}
	return { resolved, warnings };
}

export function summarizeSkillRunArtifact(
	artifact: SkillRunArtifact,
): SkillWorkflowArtifactSummary {
	return {
		path: artifact.path,
		mimeType: artifact.mimeType,
		sizeBytes: artifact.sizeBytes,
		outcome: artifact.outcome,
		attempt: artifact.attempt,
		storage: artifact.contentR2Key ? "r2" : "inline",
		createdAt: artifact.createdAt ?? null,
		sha256: artifact.sha256 ?? null,
	};
}
