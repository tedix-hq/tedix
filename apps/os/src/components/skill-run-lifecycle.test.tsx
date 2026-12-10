import type { SkillWorkflowStep } from "@tedix/api-contract/contracts/cognitive";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	SkillRunPauseResume,
	SkillRunStepRecordsList,
} from "./skill-run-lifecycle";

const noop = () => {};
const html = (status: string) =>
	renderToStaticMarkup(
		<SkillRunPauseResume
			status={status}
			pending={false}
			onPause={noop}
			onResume={noop}
		/>,
	);

describe("skill run lifecycle", () => {
	it("offers Pause when running, Resume when paused, and lists step records", () => {
		expect(html("running")).toContain("Pause");
		expect(html("paused")).toContain("Resume");
		expect(html("running")).not.toContain("Resume");
		expect(html("succeeded")).toBe("");

		const step = {
			path: "epochs/0/steps/fetch/1/attempts/1.json",
			name: "fetch",
			count: 1,
			executionEpoch: 0,
			kind: "attempt",
			attempt: 1,
			outcome: "success",
			status: "succeeded",
			provenance: "step_artifact",
			mimeType: "application/json",
			sizeBytes: 64,
		} as SkillWorkflowStep;
		const list = renderToStaticMarkup(
			<SkillRunStepRecordsList steps={[step]} />,
		);
		expect(list).toContain("fetch");
		expect(list).toContain("attempt · succeeded");
	});
});
