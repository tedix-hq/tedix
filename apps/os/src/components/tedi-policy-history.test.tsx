import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { PolicyDiffList, toggleComparedRevision } from "./tedi-policy-history";

it("shows added, removed, and changed values in the comparison", () => {
	const markup = renderToStaticMarkup(
		<PolicyDiffList
			changes={[
				{ path: "$.tools.allow", kind: "added", after: [] },
				{ path: "$.tools.limit", kind: "removed", before: 5 },
				{
					path: "$.tools.enabled",
					kind: "changed",
					before: false,
					after: true,
				},
			]}
		/>,
	);

	expect(markup).toContain('aria-label="Policy changes"');
	expect(markup).toContain(">tools.allow<");
	expect(markup).toContain("Now []");
	expect(markup).toContain("Was 5");
	expect(markup).toContain("false → true");
});

it("shows the caller's message for an empty comparison", () => {
	const markup = renderToStaticMarkup(
		<PolicyDiffList changes={[]} emptyLabel="No template rules changed." />,
	);

	expect(markup).toContain("No template rules changed.");
	expect(markup).not.toContain("<ul");
});

it("replaces the first comparison pick when a third revision is checked", () => {
	const selected = toggleComparedRevision(["v3", "v1"], "v2", true);

	expect(selected).toEqual(["v1", "v2"]);
	expect(toggleComparedRevision(selected, "v1", true)).toEqual(selected);
	expect(toggleComparedRevision(selected, "v1", false)).toEqual(["v2"]);
});
