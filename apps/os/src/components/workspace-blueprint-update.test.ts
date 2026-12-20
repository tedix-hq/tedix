import { expect, it, vi } from "vite-plus/test";
import {
	blueprintUpdateCandidate,
	blueprintUpdateChanges,
} from "./workspace-blueprint-update-candidate";

vi.mock("@/lib/api", () => ({ osApi: {} }));

it("offers only a newer published revision to a pinned workspace", () => {
	const workspace = {
		sourceBlueprintRevisionNumber: 2,
		blueprintDecision: null,
	};
	const current = {
		id: "revision-3",
		revision: 3,
		publishedAt: "2026-12-20T00:00:00Z",
	};

	expect(blueprintUpdateCandidate(workspace, current)).toEqual({
		id: current.id,
		revision: 3,
	});
	expect(
		blueprintUpdateCandidate(workspace, { ...current, publishedAt: null }),
	).toBeNull();
	expect(
		blueprintUpdateCandidate(workspace, { ...current, revision: 2 }),
	).toBeNull();
	expect(
		blueprintUpdateCandidate(
			{ ...workspace, sourceBlueprintRevisionNumber: null },
			current,
		),
	).toBeNull();
});

it("describes app and requirement changes, omitting unchanged entries", () => {
	const requirement = {
		kind: "skill" as const,
		verdictAtInstantiation: null,
		pinnedVerdict: null,
		candidateVerdict: null,
		driftedSinceInstantiation: false,
		pinnedDeclaredPin: null,
		candidateDeclaredPin: null,
		candidateResolvedPin: null,
		reason: "Blueprint comparison",
	};

	expect(
		blueprintUpdateChanges({
			gadgetChanges: [
				{ change: "unchanged", name: "Dashboard" },
				{ change: "removed", name: "Reports" },
			],
			requirementChanges: [
				{ ...requirement, change: "unchanged", subject: "Sync" },
				{ ...requirement, change: "repinned", subject: "Review" },
			],
		}),
	).toEqual([
		"Removed app (archived, not deleted): Reports",
		"Needs a different version of Review",
	]);
});
