import { renderToStaticMarkup } from "react-dom/server";
import { humanHandInStep } from "@tedix/api-contract/schemas/work-item-detail";
import { expect, it } from "vite-plus/test";
import { EvidenceReference } from "./work-evidence-reference";
import { unansweredMention } from "./work-item-overview";
import { WorkItemStatusSummary } from "./work-item-status";

it("explains the executor wait alongside the required capabilities and authorities", () => {
	const html = renderToStaticMarkup(
		<WorkItemStatusSummary
			disposition="accepted"
			needsExecutor
			readiness={{
				state: "capability_blocked",
				ready: false,
				reasons: [
					{
						code: "capability_blocked",
						detail: "Waiting for an executor with browser.read",
					},
				],
			}}
			requirements={{
				requiredCapabilities: ["browser.read", "repo.read"],
				requiredAuthorities: ["release:approve"],
			}}
		/>,
	);
	expect(html).toContain(
		"Waiting for an agent with this access: browser.read.",
	);
	expect(html).toContain("Tools");
	expect(html).toContain("browser.read, repo.read");
	expect(html).toContain("Permissions");
	expect(html).toContain("release:approve");
});

it("uses the returned task revision while readiness still describes its hand-in", () => {
	const step = humanHandInStep({
		disposition: "accepted",
		executorType: "human",
		reviewPolicy: "none",
		handedInAt: null,
		metadata: {
			humanHandInBy: "member",
			handInFeedback: { reason: "Add a receipt" },
		},
	});
	expect(step).toEqual({
		label: "Sent back for changes",
		changes: "Add a receipt",
	});
	const status = renderToStaticMarkup(
		<WorkItemStatusSummary
			humanStepShown={!!step}
			disposition="accepted"
			readiness={{
				state: "evaluation_required",
				ready: false,
				reasons: [
					{ code: "evaluation_required", detail: "Waiting for review" },
				],
			}}
			requirements={{ requiredCapabilities: [], requiredAuthorities: [] }}
		/>,
	);
	expect(status).not.toContain("Waiting for review");
});

it("does not show stale pre-acceptance readiness on an accepted task", () => {
	const html = renderToStaticMarkup(
		<WorkItemStatusSummary
			disposition="accepted"
			readiness={{
				state: "not_accepted",
				ready: false,
				reasons: [
					{ code: "not_accepted", detail: "Work Item is not accepted" },
				],
			}}
			requirements={{ requiredCapabilities: [], requiredAuthorities: [] }}
		/>,
	);
	expect(html).not.toContain("Nobody has accepted it yet");
});

it.each([
	["failed", "The last run did not finish."],
	["expired", "The last run did not finish."],
	["cancelled", "The last run was stopped."],
	[null, "Waiting for Nova to start."],
])("shows the next step after a %s run on a ready task", (outcome, message) => {
	const runHref = "/work/items/task?attempt=last-run";
	const html = renderToStaticMarkup(
		<WorkItemStatusSummary
			disposition="accepted"
			assignedTedi="Nova"
			readiness={{ state: "ready", ready: true, reasons: [] }}
			requirements={{ requiredCapabilities: [], requiredAuthorities: [] }}
			latestRunOutcome={outcome}
			latestRunHref={runHref}
			restartAction={<button>Start again</button>}
		/>,
	);
	expect(html).toContain(message);
	if (outcome) {
		expect(html).toContain(`href="${runHref}"`);
		expect(html).toContain("Start again");
		expect(html).not.toContain("Waiting for Nova to start.");
	} else {
		expect(html).not.toContain("Start again");
	}
});

it.each([
	"javascript:alert(1)",
	"data:text/html,unsafe",
	"file:///etc/passwd",
	"artifact://receipt/1",
])("renders evidence %s as inert text", (uri) => {
	const html = renderToStaticMarkup(
		<EvidenceReference uri={uri} label="Evidence" />,
	);
	expect(html).not.toContain("href=");
	expect(html).toContain(uri.replaceAll("&", "&amp;"));
});

it("shows why the assigned tedi could not answer until someone writes again", () => {
	const failure = {
		authorType: "system",
		body: "Nova couldn’t answer because its run stopped early.",
		metadata: { source: "work_comment_mention_failure", tediId: "nova" },
	};
	const person = { authorType: "user", body: "@Nova hello", metadata: {} };
	const other = { authorType: "system", body: "Sent.", metadata: {} };
	const read = (executorId: string, comments: unknown[]) =>
		unansweredMention({ executorType: "tedi", executorId }, comments as never);
	expect(read("nova", [person, failure, other])).toBe(failure.body);
	expect(read("nova", [person, failure, person])).toBeUndefined();
	expect(read("scout", [person, failure])).toBeUndefined();
});
