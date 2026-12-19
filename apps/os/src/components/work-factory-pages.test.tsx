import { renderToStaticMarkup } from "react-dom/server";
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
