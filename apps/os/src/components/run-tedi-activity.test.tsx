import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { LinkedTediActivityDetails } from "./run-tedi-activity";

describe("linked tedi activity", () => {
	it("shows readable task status and distinguishes tool and delegation events", () => {
		const events = [
			["tool.started", "Search records · Started"],
			["tool.completed", "Search records · Completed"],
			["tool.failed", "Search records · Failed"],
			["subagent.started", "Delegation · Started"],
			["subagent.completed", "Delegation · Completed"],
			["subagent.failed", "Delegation · Failed"],
		] as const;
		const html = renderToStaticMarkup(
			<LinkedTediActivityDetails
				activity={{
					status: "available",
					activitySource: "linked_tedi_run",
					runStatus: "input_required",
					actions: events.map(([kind]) => ({
						id: kind,
						kind,
						createdAt: "2026-01-01",
						toolName: "search_records",
					})),
					finalResult: { status: "unavailable" },
					truncated: false,
				}}
			/>,
		);
		expect(html).toContain("Task status: Input required");
		for (const [, label] of events) expect(html).toContain(label);
	});

	it("keeps redacted or unavailable activity hidden even if a payload is supplied", () => {
		for (const status of ["redacted", "unavailable"] as const) {
			const html = renderToStaticMarkup(
				<LinkedTediActivityDetails
					activity={{
						status,
						actions: [
							{
								id: "event",
								kind: "tool.completed",
								createdAt: "2026-01-01",
								toolName: "secret action",
							},
						],
						finalResult: { status: "available", content: "secret result" },
						truncated: false,
					}}
				/>,
			);
			expect(html).not.toContain("secret action");
			expect(html).not.toContain("secret result");
		}
	});
	it("does not expose a redacted final result", () => {
		const html = renderToStaticMarkup(
			<LinkedTediActivityDetails
				activity={{
					status: "available",
					activitySource: "linked_tedi_run",
					actions: [],
					finalResult: { status: "redacted", content: "hidden final" },
					truncated: false,
				}}
			/>,
		);
		expect(html).not.toContain("hidden final");
	});
});
