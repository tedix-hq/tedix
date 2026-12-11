import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { WorkDashboardAreas } from "./work-dashboard-areas";

it("links each area once and accounts for all work shown in the tiles", () => {
	const consoleArea = {
		projectId: "console",
		name: "Console",
		href: "/workspace/engineering?workpiece=gadget:console&pane=workpiece",
	};
	const other = { projectId: "other" };
	const unfiled = { projectId: null };
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<WorkDashboardAreas
			areas={[
				consoleArea,
				{ ...consoleArea, href: "/duplicate" },
				{ projectId: "data", name: "Data", href: "/data" },
			]}
			ready={[
				{ ...consoleArea, ready: 2 },
				{ ...other, ready: 3 },
				{ ...unfiled, ready: 1 },
			]}
			running={[consoleArea, unfiled]}
			stuck={[consoleArea, other, unfiled]}
			landed={[consoleArea]}
		/>,
	);
	expect(
		[...container.querySelectorAll("tbody tr, tfoot tr")].map((row) =>
			[...row.children].map((cell) => cell.textContent),
		),
	).toEqual([
		["Console", "2", "1", "1", "1"],
		["Data", "0", "0", "0", "0"],
		["Other work", "4", "1", "2", "0"],
	]);
	expect(
		[...container.querySelectorAll("tbody a")].map((link) =>
			link.getAttribute("href"),
		),
	).toEqual([consoleArea.href, "/data"]);
});
