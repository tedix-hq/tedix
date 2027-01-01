import { describe, expect, it } from "vite-plus/test";
import type { JsonValue } from "../schemas/common";
import { withoutRoutingFigures } from "./withheld-billing";
import {
	holdsPlanShare,
	holdsSplitReading,
	publicRoutingNote,
	publicWorkMetadata,
	publicWorkResponse,
	publicWorkText,
	withoutWorkFigures,
	workResponseWithFigures,
} from "./work-billing-notes";

// Every figure in these fixtures is invented.
const FIGURE = /98765|43\.21|\b61\b/;
const RECEIPT = {
	workVersion: 3,
	decider: "Clef",
	selected: { executor: "codex", model: "example-model", effort: "high" },
	routingMode: { mode: "adaptive", source: "organization" },
	routeReason: {
		probability: 0.8,
		cutoff: 0.5,
		refused: [{ route: "t3", why: "61% of its weekly allowance used" }],
	},
	scoring: { summary: "98765 USD", choices: [{ expectedCostUsd: 98765 }] },
	reason: "43.21 USD of credits left",
};
const NOTE = `Clef chose Codex on example-model at high effort, 80% likely: Allowance pacing chose it (Example: $43.21 left). Routing model x, 12 ms.\nRunner choice: ${JSON.stringify(RECEIPT)}`;

describe("billing figures in Work notes", () => {
	it("keeps the pick and a receipt the runner can resume from", () => {
		const note = publicWorkText(NOTE);
		expect(note).not.toMatch(FIGURE);
		const [summary, receipt] = note.split("\n");
		expect(summary).toBe("Clef chose Codex on example-model at high effort.");
		expect(JSON.parse(receipt!.slice("Runner choice: ".length))).toMatchObject({
			workVersion: 3,
			selected: RECEIPT.selected,
			routingMode: RECEIPT.routingMode,
			routeReason: { probability: 0.8, cutoff: 0.5 },
		});
		// Notes are projected when stored and again when read.
		expect(publicWorkText(note)).toBe(note);
		expect(publicWorkText(NOTE.slice(0, -40))).toBe(summary);
	});

	it.each([
		"The runner has $43.21 left.",
		"This attempt cost 43.21 USD",
		"balance: 98765",
		"Codex: 61% remaining",
		"It used 61 % of the weekly allowance; retrying.",
		"98765 credits spent",
		"Codex used 61% so far",
		"Plan usage: 61%",
		"61% is left until Monday",
		'Result {"expectedCostUsd":98765,"allowance":{"used":61}}',
	])("withholds a quoted reading: %s", (text) => {
		const shown = publicWorkText(text);
		expect(shown).not.toMatch(FIGURE);
		expect(shown).toContain("/usage");
		expect(publicWorkText(shown)).toBe(shown);
	});

	it.each([
		"Quote for the client: $500 for the poster.",
		"98% of tests pass; 12 files changed in 61 seconds.",
		"Clef chose Codex on example/model-6.2 at default effort.",
		"Commit 98765ab fixes the credit note form.",
		"Memory used 61%, disk usage 43%.",
	])("leaves other text alone: %s", (text) => {
		expect(publicWorkText(text)).toBe(text);
		expect(publicRoutingNote("Clef chose nothing yet")).toBeNull();
	});

	it.each([
		"The trip costs €400, so €100 is left.",
		"Marketing budget: $5,000. Spent: $3,200. Remaining: $1,800.",
		"Invoice total: €240. Paid: €100. Balance: €140.",
		"The party costs 85 euros and 35 euros remain.",
		"Total: €85. You have €35 left of your €120 budget.",
		"Total spent: EUR 85 (45 + 28 + 12).\nMoney left from EUR 120: EUR 35.",
		"Total spent: 85 euros.\nBalance: 35 euros.",
		"The gym subscription costs €30 per month.",
		"Travel agents charged EUR 85 for the trip.",
		"The cost of the model railway is €85.",
		"Q4 spend: €85. Travel allowance: €35.",
		"Drink tokens cost €5 and the print run cost €85.",
		"We run a shop and spent €85 on Google Ads.",
		"I used Tedix to add up the picnic receipts: total spent EUR 85, with EUR 35 left.",
	])(
		"keeps customer amounts in Work responses and saved reports: %s",
		(summary) => {
			const response = { summary };
			expect(publicWorkResponse(response)).toEqual(response);
			expect(workResponseWithFigures(response)).toEqual(response);
			expect(withoutWorkFigures(response)).toBe(response);
		},
	);

	it.each([
		[
			"The Tedix plan will cost EUR 77 per month, but the picnic cost EUR 85, with EUR 35 left.",
			"The Tedix plan will cost [see /usage] per month, but the picnic cost EUR 85, with EUR 35 left.",
		],
		[
			"The picnic cost €85 and OpenAI billed this run €77 for output tokens.",
			"The picnic cost €85 and OpenAI billed this run [see /usage] for output tokens.",
		],
		[
			"OpenAI billed this run 77 euros for output tokens and the picnic cost 77 euros.",
			"OpenAI billed this run [see /usage] for output tokens and the picnic cost 77 euros.",
		],
		[
			"get_org_usage returned EUR 77 but the picnic cost EUR 85, with EUR 35 left.",
			"get_org_usage returned [see /usage] but the picnic cost EUR 85, with EUR 35 left.",
		],
		[
			"get_org_usage returned EUR 77, €23 and 9 euros, and the picnic cost 9 euros, with €35 left.",
			"get_org_usage returned [see /usage], [see /usage] and [see /usage], and the picnic cost 9 euros, with €35 left.",
		],
		[
			"Tedix used the receipt figures: spent €85, with 35 euros left, and OpenAI billed the run EUR 77.",
			"Tedix used the receipt figures: spent €85, with 35 euros left, and OpenAI billed the run [see /usage].",
		],
		[
			"OpenAI billed this run EUR 77 and 23 euros in fees; the picnic cost €85.",
			"OpenAI billed this run [see /usage] and [see /usage] in fees; the picnic cost €85.",
		],
		[
			"get_org_usage returned:\n- Fees: EUR 77\n- Invoice: 23 euros\n- Picnic cost: €85\n- Remaining: €35",
			"get_org_usage returned:\n- Fees: [see /usage]\n- Invoice: [see /usage]\n- Picnic cost: €85\n- Remaining: €35",
		],
	])(
		"withholds just the billing clause in a mixed result: %s",
		(summary, expected) => {
			expect(publicWorkResponse({ summary })).toEqual({ summary: expected });
			expect(withoutWorkFigures({ summary })).toEqual({ summary: expected });
			expect(publicWorkText(expected)).toBe(expected);
		},
	);

	it.each(["€12.34", "EUR 12.34", "12.34 euros"])(
		"withholds the same currency formats when quoting a billing read: %s",
		(amount) => {
			for (const separator of [" ", "\n"]) {
				const prefix = `Total spent: EUR 85.${separator}get_org_usage returned`;
				const summary = `${prefix} ${amount}.`;
				const expected = `${prefix} [see /usage].`;
				expect(publicWorkText(summary)).toBe(expected);
				expect(withoutWorkFigures(summary)).toBe(expected);
			}
		},
	);

	// None of these names the read, so only who charged or for what can tell.
	it.each([
		"The Tedix plan will cost EUR 98765 per month",
		"## Tedix plan\n\nEUR 98765 per month",
		"The bill from Tedix is 98765 euros.",
		"The invoice from Tedix is EUR 98765.",
		"Your organization has $98765 left on its Tedix plan.",
		"The workspace plan renews at EUR 98765.",
		"OpenAI billed this run EUR 98765 for output tokens.",
		"EUR 98765 was billed by OpenAI.",
		"We paid Anthropic 98765 dollars for the tokens.",
		"This run was billed EUR 98765.",
		"The cost of running the agent was $98765.",
		"Model calls cost $98765.",
		"Output tokens: €98765",
	])(
		"withholds a paraphrased billing amount beside a result: %s",
		(billing) => {
			const answer = "Total spent: EUR 85.\nMoney left: EUR 35.";
			const summary = `${answer}\n\n${billing}`;
			for (const shown of [
				publicWorkText(summary),
				workResponseWithFigures({ summary }).summary,
				withoutWorkFigures(summary),
				JSON.parse(withoutWorkFigures(JSON.stringify({ summary }))).summary,
			]) {
				expect(shown).toContain(answer);
				expect(shown).toContain("[see /usage]");
				expect(shown).not.toMatch(FIGURE);
			}
		},
	);

	it("projects nested metadata and keeps what the runner acts on", () => {
		const metadata = {
			runnerLimits: { maxTokens: 98765 },
			laneResult: { outcomeText: "Set the model budget: spend $43.21" },
			routing: {
				executor: "codex",
				clef: { scoring: 98765 },
				balance: { remainingUsd: 98765 },
			},
			audit: [{ note: "balance: 98765", costMicros: 98765, status: "ok" }],
			usage: { inputTokens: 1200, costUsd: 98765 },
			planUsage: { windows: [{ usedPercent: 61 }] },
			runnerSubscription: { window: "Weekly", before: 61, after: 61 },
			usageReported: false,
		};
		expect(publicWorkMetadata(metadata)).toEqual({
			runnerLimits: { maxTokens: 98765 },
			laneResult: metadata.laneResult,
			routing: { executor: "codex" },
			audit: [{ note: "balance: [see /usage]", status: "ok" }],
			usage: { inputTokens: 1200 },
			usageReported: false,
		});
		const response = publicWorkResponse({
			description: "Keep model spend under $43.21",
			comments: [{ body: NOTE, metadata: { balance: 98765 } }],
		});
		expect(response.description).toBe("Keep model spend under $43.21");
		expect(JSON.stringify(response.comments)).not.toMatch(FIGURE);
	});

	it("leaves amounts in their fields for a reader with billing access, not in notes", () => {
		const run = {
			costUsd: 98765,
			metadata: {
				expectedCostUsd: 98765,
				runnerSubscription: { window: "Weekly", before: 61, after: 61 },
				routing: {
					clef: { scoring: { choices: [{ expectedCostUsd: 98765 }] } },
				},
			},
		};
		const shown = workResponseWithFigures({
			run,
			body: NOTE,
			metadata: { routing: { reason: "Codex: 61% remaining" } },
		});
		expect(shown.run).toEqual(run);
		expect(shown.body).toBe(publicWorkText(NOTE));
		expect(JSON.stringify(shown.metadata)).not.toMatch(FIGURE);
	});

	it("tells a saved figure from a receipt that only names the pick", () => {
		const fenced = (text: string) =>
			`<<<external_work_comment>>>\n${text}\n<<<end_external_work_comment>>>`;
		const clean = publicWorkText(NOTE);
		// Cut text loses the field names that mark a request, so it has none here.
		const cut = (body: string) =>
			JSON.stringify({ comments: [{ body: fenced(body), at: "x" }] }).slice(
				0,
				-12,
			);
		const answer = (body: string) => ({
			ok: true,
			value: {
				title: "Keep spend under $43.21",
				latestRun: { report: null, costUsd: null, maxCostUsd: 98765 },
				comments: [{ body: fenced(body), createdAt: "2026-12-26" }],
			},
		});
		for (const note of [
			clean,
			"Clef chose Codex on example/model-6.2 at high effort: it fits.",
			"98% of tests pass.",
		])
			for (const saved of [
				note,
				answer(note),
				JSON.stringify(answer(note)),
				JSON.stringify({ text: JSON.stringify(answer(note)) }),
				cut(note),
			])
				expect(withoutWorkFigures(saved)).toBe(saved);
		for (const note of [
			NOTE,
			NOTE.slice(0, -40),
			"The lane used 61% of its weekly plan.",
			"Runner choice: example used 61",
			"Pacer chose Codex: 61 against 98765.\nRunner choice: {}",
		])
			for (const saved of [
				note,
				answer(note),
				JSON.stringify(answer(note)),
				JSON.stringify({ text: JSON.stringify(answer(note)) }),
				cut(note),
			]) {
				const shown = withoutWorkFigures(saved);
				expect(shown).not.toEqual(saved);
				const text = typeof shown === "string" ? shown : JSON.stringify(shown);
				expect(
					text.replace("under $43.21", "").replace(/maxCostUsd\W+98765/, ""),
				).not.toMatch(FIGURE);
				expect(withoutWorkFigures(shown)).toBe(shown);
			}
		expect(
			withoutWorkFigures({ planUsage: { used: 61 }, state: "ok" }),
		).toEqual({ state: "ok" });
	});

	const SPLIT = [
		"Plan usage\n61%",
		"Plan usage:\r\n61%",
		"## Weekly plan\n\n- Codex: 61%\n- Other tool: 43.21%",
		"**Codex weekly limit**\n\nCodex\n61% used",
		"Plan usage:\n\nCodex stands at 61% while the other tool rests.",
		"Plan\n61 %",
		"planUsage\n---\n61 / 100 %",
		"1. _Plan usage_\n```\nCodex: 61%\n```",
		"How much of the plan is used?\n\n[61%]",
		"61%\nPlan usage",
		"The lane has used 61%\nof its weekly plan.",
		"The weekly plan is now\nat 61% and resets soon.",
		"I checked the weekly plan. 61%.",
		"Credits left\n98765",
		"Plan usage\nCodex: 61",
		"Costs of this attempt:\n$43.21",
		"## Run costs\n\n- Codex: $43.21",
		"| Tool | Plan used |\n| --- | --- |\n| Codex | 61 |",
		"| Reading | Now |\n| --- | --- |\n| Plan usage | 61% |",
	];
	it.each(SPLIT)("judges a label and its value together: %j", (note) => {
		const shown = publicWorkText(note);
		expect(shown).not.toMatch(FIGURE);
		expect(shown).toContain("/usage");
		expect(publicWorkText(shown)).toBe(shown);
		const answer = {
			comments: [
				{
					body: `<<<external_work_comment>>>\n${note}\n<<<end_external_work_comment>>>`,
				},
			],
		};
		const text = JSON.stringify(answer);
		const plain = JSON.stringify({ report: note, at: "x" });
		for (const saved of [
			note,
			answer,
			text,
			text.slice(0, -4),
			plain.slice(0, -2),
			plain.slice(0, -10),
		]) {
			const kept = withoutWorkFigures(saved);
			expect(kept).not.toBe(saved);
			expect(JSON.stringify(kept)).not.toMatch(FIGURE);
			expect(withoutWorkFigures(kept)).toBe(kept);
		}
	});

	it.each([
		{ label: "Plan usage", value: "61%" },
		{ name: "Weekly plan", percent: 61 },
		["Plan usage", "61%"],
		{
			rows: [
				["Tool", "Plan used"],
				["Codex", 61],
			],
		},
		{ rows: [["Plan usage", "61%"]] },
	])("judges separate entries together: %j", (nested) => {
		const input = { report: { parts: [nested] } };
		for (const shown of [
			publicWorkMetadata(input),
			withoutWorkFigures(input),
			withoutRoutingFigures(input as JsonValue),
		])
			expect(JSON.stringify(shown)).not.toMatch(FIGURE);
	});

	it.each([
		"Plan:\n1. Raise coverage to 61%\n2. Remove 12 files",
		"Tests:\n61%",
		"Memory usage:\n61%",
		"Plan usage: see /usage\n\n## Tests\n61% of tests pass",
		"Plan usage is on another page.\n\nThe build is 61% smaller now.",
		"Token usage\nInput tokens: 98765",
		"Usage:\nPort: 98765",
		"Rate limits:\nBurst: 98765",
		"Run costs:\n61% of tests pass",
		"| Suite | Passed |\n| --- | --- |\n| Database | 61% |",
	])("keeps a number whose label is about something else: %j", (note) => {
		expect(publicWorkText(note)).toBe(note);
		const saved = { comments: [{ body: note }] };
		expect(withoutWorkFigures(saved)).toBe(saved);
	});

	// The same words get the same answer wherever the label stands.
	const LAYOUTS: Record<string, (label: string, value: string) => string> = {
		"on one line": (label, value) => `${label}: ${value}`,
		"in a sentence": (label, value) => `${label} is at ${value}.`,
		"on the line above": (label, value) => `${label}\n${value}`,
		"as a heading": (label, value) => `## ${label}\n\n${value}`,
		"over a list": (label, value) => `${label}:\n- Codex: ${value}`,
		"on the line below": (label, value) => `${value}\n${label}`,
		"as a column": (label, value) =>
			`| Name | ${label} |\n| --- | --- |\n| Codex | ${value} |`,
		"as a row": (label, value) =>
			`| Reading | Now |\n| --- | --- |\n| ${label} | ${value} |`,
	};
	it.each(Object.entries(LAYOUTS))(
		"tells a billing label from a technical one %s",
		(_name, layout) => {
			for (const label of [
				"Plan usage",
				"Weekly plan",
				"Codex weekly limit",
				"5h window",
				"Allowance",
				"Subscription usage",
				"Credits left",
				"Codex balance",
				"Quota",
				"Headroom",
				"Shared plan",
				"Acme plan",
			]) {
				const note = layout(label, "61%");
				expect(publicWorkText(note), note).not.toMatch(FIGURE);
				expect(
					JSON.stringify(withoutWorkFigures({ comments: [{ body: note }] })),
					note,
				).not.toMatch(FIGURE);
			}
			for (const label of [
				"Load balance",
				"Load-balancing",
				"Work-life balance",
				"Balance across nodes",
				"Rollout plan",
				"Test plan",
				"Seating plan",
				"Disk quota",
				"CPU headroom",
				"Feature usage",
				"Weekly active users",
				"Pace of the migration",
			]) {
				const note = layout(label, "61%");
				expect(publicWorkText(note)).toBe(note);
				const saved = { comments: [{ body: note }] };
				expect(withoutWorkFigures(saved)).toBe(saved);
			}
		},
	);

	it.each([
		"Balance\n61%",
		"Memory\n61% used",
		"## Load balance\n\n- Node A: 61%\n- Node B: 39%",
		"The plan is 61% done.",
		"Plan:\n- Raise coverage to 61%",
		"Weekly plan: 61% of tests pass",
		"Load balance: 98765",
		"Office costs:\n$43.21",
		'Result {"loadBalance":61,"remainingTests":61}',
	])("needs more than an everyday word: %j", (note) => {
		expect(publicWorkText(note)).toBe(note);
		expect(withoutWorkFigures(note)).toBe(note);
	});

	it("reads a route's forecast with the routing note it stands in", () => {
		const pick = "Allowance pacing chose the route.";
		const around = [
			(body: string) => `${pick}\n\n${body}`,
			(body: string) => `${body}\n\n${pick}`,
			(body: string) => `Clef chose Codex at high effort.\n${body}`,
		];
		for (const note of [
			...[
				"## Forecast\n61%",
				"## Forecast\n\nCodex\n61%",
				"## Forecast\n\nCodex ends the week at 61%.",
				"## Next steps\nShip it.\n\n## Forecast\n- Codex: 61%",
				"| Route | Forecast |\n| --- | --- |\n| Codex | 61% |",
				"Forecast:\nforecast 61 today, 43.21 per run",
				"61%",
			].flatMap((body) => around.map((put) => put(body))),
			"Allowance pacing forecast\n61%",
			"Routing forecast:\nExpected to reach 61% by Monday.",
			"Weekly forecast\n\nCodex: 61%",
		]) {
			const shown = publicWorkText(note);
			expect(shown, note).not.toMatch(FIGURE);
			expect(publicWorkText(shown)).toBe(shown);
			expect(withoutWorkFigures(note), note).not.toMatch(FIGURE);
		}
		for (const body of [
			"Load balance\n61%",
			"## Load balancing\n\n- Node A: 61%\n- Node B: 39%",
			"## Results\n\nCodex\n61%",
			"## Forecast\n\nTest coverage: 61%",
			"Adoption\n61%",
			"Sales forecast\n61%",
			"| Suite | Passed |\n| --- | --- |\n| Database | 61% |",
			"The draft is 61% done.",
		])
			for (const note of [body, ...around.map((put) => put(body))]) {
				expect(publicWorkText(note)).toBe(note);
				expect(withoutWorkFigures(note)).toBe(note);
			}
	});

	it("keeps every word of a note that has no room for a link", () => {
		for (const length of [40, 140, 150, 199, 200, 1990, 2000]) {
			const start = "Plan usage\n61%\n\nWeekly plan\n61%\n\n";
			const end = " and the last word";
			const note = start + "x".repeat(length - 57 > 0 ? length - 57 : 1) + end;
			const shown = publicWorkText(note);
			expect(shown).not.toMatch(FIGURE);
			expect(shown.endsWith(end)).toBe(true);
			expect(shown.length).toBeLessThanOrEqual(
				Math.max(150, Math.ceil(note.length / 100) * 100),
			);
			expect(publicWorkText(shown)).toBe(shown);
		}
	});

	it("judges each figure of a note by its own subject", () => {
		expect(
			publicWorkText(
				"Load balance\n40%\n\nPlan usage\n61%\n\nThe test lane used 61% of its weekly plan, and 98% of tests pass.",
			),
		).toBe(
			"Load balance\n40%\n\nPlan usage\n[see /usage]\n\nThe test lane used [see /usage] of its weekly plan, and 98% of tests pass.",
		);
		const nested = {
			loadBalance: 61,
			parts: [{ label: "Load balance", percent: 61 }, ["Disk quota", "61%"]],
		};
		expect(publicWorkMetadata(nested)).toEqual(nested);
		expect(withoutWorkFigures(nested)).toBe(nested);
	});

	it("reads the answers of one turn together", () => {
		expect(holdsSplitReading(["Weekly plan", "Codex\n61%"])).toBe(true);
		expect(holdsPlanShare("It has used 61% of the plan.")).toBe(true);
		expect(holdsPlanShare("Plan usage:\n61%")).toBe(true);
		const receipt = publicWorkText(NOTE);
		expect(holdsSplitReading([receipt, "Weekly plan", "Tests\n61%"])).toBe(
			false,
		);
		for (const reply of [
			"The ads spend is $43.21, 61% of the budget.",
			"Allowance pacing chose Codex.\nThe draft is 61% done.",
			"61% of tests pass.",
		])
			expect(holdsPlanShare(reply)).toBe(false);
	});
});
