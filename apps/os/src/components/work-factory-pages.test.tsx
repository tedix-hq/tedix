import { renderToStaticMarkup } from "react-dom/server";
import { humanHandInStep } from "@tedix/api-contract/schemas/work-item-detail";
import { expect, it } from "vite-plus/test";
import { EvidenceReference } from "./work-evidence-reference";
import { WorkItemStatusSummary } from "./work-item-status";

it("explains the executor wait alongside the required capabilities and authorities", () => {
	const html = renderToStaticMarkup(
		<WorkItemStatusSummary
			disposition="accepted"
			accountableOwnerId={null}
			needsExecutor
			readiness={{
				state: "capability_blocked",
				ready: false,
				reasons: [{ detail: "Waiting for an executor with browser.read" }],
			}}
			requirements={{
				requiredCapabilities: ["browser.read", "repo.read"],
				requiredAuthorities: ["release:approve"],
			}}
		/>,
	);
	expect(html).toContain("Waiting for an executor with browser.read");
	expect(html).toContain("Required capabilities");
	expect(html).toContain("browser.read, repo.read");
	expect(html).toContain("Required authorities");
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
			accountableOwnerId={null}
			readiness={{
				state: "evaluation_required",
				ready: false,
				reasons: [{ detail: "Waiting for review" }],
			}}
			requirements={{ requiredCapabilities: [], requiredAuthorities: [] }}
		/>,
	);
	expect(status).not.toContain("Waiting for review");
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
