import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	SkillRunUsefulnessView,
	type RunUsefulness,
} from "./skill-run-usefulness";

const RUN = "7a1c0000-0000-4000-8000-000000000001";
const WORK = "7a1c0000-0000-4000-8000-000000000002";
const OBSERVATION = "7a1c0000-0000-4000-8000-000000000003";

function render(overrides: Partial<RunUsefulness>) {
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(
		<SkillRunUsefulnessView
			usefulness={{
				runId: RUN,
				workItemId: WORK,
				alignment: "unknown",
				reason: "no_observation",
				evidenceSource: "none",
				observationIds: [],
				...overrides,
			}}
		/>,
	);
	return host;
}

describe("SkillRunUsefulnessView", () => {
	it("shows the verdict with its cited observations, or says not assessed and why", () => {
		const verdict = render({
			alignment: "contradicts",
			reason: "assessment",
			evidenceSource: "human_attestation",
			observationIds: [OBSERVATION],
		});
		expect(verdict.textContent).toContain("Contradicts the outcome");
		expect(verdict.textContent).toContain("Observed and recorded by a person");
		expect(
			verdict.querySelector('[aria-label="Observations cited"]')?.textContent,
		).toBe(OBSERVATION);
		expect(verdict.textContent).not.toContain("Not assessed");

		const abstained = render({ reason: "unlinked", workItemId: null });
		expect(abstained.textContent).toContain("Not assessed");
		expect(abstained.textContent).toContain("not linked to a Work Item");
		expect(
			abstained.querySelector('[aria-label="Observations cited"]'),
		).toBeNull();
		expect(abstained.textContent).not.toContain("Contradicts");
	});
});
