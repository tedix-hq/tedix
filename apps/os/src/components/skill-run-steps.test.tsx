import type {
	SkillWorkflowStep,
	SkillWorkflowToolCall,
} from "@tedix/api-contract/contracts/cognitive";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	SkillRunStepsSection,
	openSkillRunFailedItem,
} from "./skill-run-steps";

const SKILL_ID = "7a1c0000-0000-4000-8000-000000000001";

function step(
	name: string,
	overrides: Partial<SkillWorkflowStep> = {},
): SkillWorkflowStep {
	return {
		path: `epochs/0/steps/${name}/1/attempts/1.json`,
		name,
		count: 1,
		executionEpoch: 0,
		kind: "attempt",
		attempt: 1,
		outcome: "success",
		status: "succeeded",
		provenance: "step_artifact",
		mimeType: "application/json",
		sizeBytes: 64,
		...overrides,
	};
}

function call(
	stepName: string,
	ordinal: number,
	namespace: string,
	method: string,
): SkillWorkflowToolCall {
	return {
		...step(stepName),
		path: `epochs/0/steps/${stepName}/1/attempts/1/calls/run/${ordinal}.json`,
		kind: "tool_call",
		ordinal,
		namespace,
		method,
	};
}

describe("SkillRunStepsSection", () => {
	it("lists each step with its tools, duration, the run cost and the failure item", () => {
		const host = document.createElement("div");
		host.innerHTML = renderToStaticMarkup(
			<SkillRunStepsSection
				steps={[
					step("read_invoices", { durationMs: 1500 }),
					step("post_summary", {
						outcome: "failure",
						status: "failed",
						durationMs: 250,
					}),
				]}
				toolCalls={[
					call("read_invoices", 1, "northwind_ledger", "list_invoices"),
					call("read_invoices", 2, "northwind_ledger", "list_invoices"),
					call("post_summary", 1, "chat", "send_message"),
				]}
				wallMs={2000}
				cost={{
					kind: "priced",
					costUsd: 1.25,
					tokens: 4200,
					provenance: "gateway_reported",
					partial: null,
				}}
				failureItem={{
					id: "f00d0000-0000-4000-8000-000000000002",
					title: "Skill run failed: invoice-digest",
				}}
			/>,
		);
		const rows = [...host.querySelectorAll("tbody tr")];
		expect(rows.map((row) => row.textContent)).toEqual([
			"Stepread_invoicesStatusSucceededTools callednorthwind_ledger.list_invoices ×2Duration1.5s",
			"Steppost_summaryStatusFailedTracked in Skill run failed: invoice-digestTools calledchat.send_messageDuration250ms",
		]);
		expect(rows[1]?.querySelector("a")?.getAttribute("href")).toBe(
			"/work/items/f00d0000-0000-4000-8000-000000000002",
		);
		expect(rows[0]?.querySelector("a")).toBeNull();
		expect(host.textContent).toContain("2 steps · 3 tool calls · took 2s");
		expect(
			host.querySelector('[data-cost-kind="priced"]')?.textContent,
		).toContain("$1.25");
	});

	it("shows a plain empty state when the run recorded no steps", () => {
		const host = document.createElement("div");
		host.innerHTML = renderToStaticMarkup(
			<SkillRunStepsSection
				steps={[]}
				toolCalls={[]}
				cost={{ kind: "absent", reason: "no_attribution_path" }}
				failureItem={null}
			/>,
		);
		expect(host.textContent).toContain("No steps recorded");
		expect(host.querySelector("table")).toBeNull();
	});
});

it("links only the skill's open 'Skill run failed' item", () => {
	const row = (
		id: string,
		sourceIntentId: string,
		disposition: "accepted" | "completed" | "cancelled" | "proposed",
	) => ({ id, title: `Item ${id}`, sourceIntentId, disposition });
	expect(
		openSkillRunFailedItem(
			[
				row("other-skill", "skill-run-failed:another", "accepted"),
				row("closed", `skill-run-failed:${SKILL_ID}`, "cancelled"),
				row("open", `skill-run-failed:${SKILL_ID}`, "proposed"),
			],
			SKILL_ID,
		),
	).toEqual({ id: "open", title: "Item open" });
	expect(
		openSkillRunFailedItem(
			[row("closed", `skill-run-failed:${SKILL_ID}`, "completed")],
			SKILL_ID,
		),
	).toBeNull();
});
