import { DEFAULT_ATTENTION_LAYOUT } from "@tedix/api-contract/schemas/attention-layout";
import type { AttentionResult } from "@tedix/api-contract/schemas/work-attention";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { AttentionBoard } from "./attention-live-view";

it("names the activity graphic with the same percentages as the source switches", () => {
	const now = new Date(2026, 0, 15, 12).getTime();
	using clock = vi.spyOn(Date, "now").mockReturnValue(now);
	const finishedCard = {
		title: "Review edits",
		projectId: null,
		column: "done",
		finishedAt: new Date(now).toISOString(),
		heartbeatAt: null,
		note: "",
		href: "/work",
	} as const;
	const cards: AttentionResult["cards"] = [
		{
			...finishedCard,
			id: "codex",
			who: "Codex",
			startedAt: new Date(now - 180_000).toISOString(),
			source: "session",
			activitySource: "local_codex",
		},
		{
			...finishedCard,
			id: "tedi",
			who: "Tedi",
			startedAt: new Date(now - 60_000).toISOString(),
			source: "run",
			activitySource: "cloud_tedi",
		},
	];

	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<AttentionBoard
			data={{ cards, projects: [], unfiled: [], truncated: false }}
			file={() => {}}
			layout={{ ...DEFAULT_ATTENTION_LAYOUT, widgets: ["contributions"] }}
		/>,
	);

	const graphic = container.querySelector(
		'[role="img"][aria-label^="Activity by source:"]',
	);
	const name = graphic?.getAttribute("aria-label");
	expect(name).toContain("Local · Codex: 75%");
	expect(name).toContain("Tedi: 25%");
	expect(name).toContain("Source unknown: 0%");
	expect(container.textContent).toContain("Local · Codex · 75%");
	expect(container.textContent).toContain("Tedi · 25%");
});

it.each([
	{ enabled: true, count: 1, wording: "1 captured request is waiting" },
	{ enabled: false, count: 2, wording: "2 captured requests are waiting" },
])(
	"shows $wording when automatic filing is enabled: $enabled",
	({ enabled, count, wording }) => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(
			<AttentionBoard
				data={{
					cards: [],
					projects: [],
					unfiled: [],
					truncated: false,
					automaticFilingEnabled: enabled,
					pendingFilingCount: count,
				}}
				file={() => {}}
				layout={{ ...DEFAULT_ATTENTION_LAYOUT, widgets: ["unfiled"] }}
			/>,
		);

		const message = container.querySelector("#attention-unfiled")?.textContent;
		expect(message).toContain(`${wording} for a confident project match.`);
		if (!enabled) expect(message).toContain("Automatic filing is paused.");
	},
);
