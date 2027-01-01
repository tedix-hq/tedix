/**
 * Writes the Control Mac panel as it looks after a task and with recent
 * requests, with sample data, to open in any browser: `bun scripts/preview-mac-steps.ts`. Nothing on the Mac
 * is read or controlled.
 */
import { join } from "node:path";
import { Window } from "happy-dom";
import { type MacReport, showRecent, showReport } from "../src/mac-steps";

const root = join(import.meta.dir, "..");
const samples: Record<string, MacReport> = {
	done: {
		asked: "Calculate 37 times 19 in Calculator",
		steps: [
			"Opened Calculator",
			"Typed “37*19” in Calculator",
			"Pressed = in Calculator",
		],
		seconds: 6,
		done: true,
		outcome: "Calculator shows 703.",
	},
	stopped: {
		asked: "Sign in to the test page with [private]",
		steps: ["Opened Safari", "Typed private text in Safari"],
		seconds: 72,
		done: false,
		outcome: "You used the mouse or keyboard, so I stopped.",
	},
};

const recent = [
	"Fill the daily report form in Safari with today's date and “Team standup”",
	"Open Calculator and work out 37 times 19",
	"Open the Downloads folder",
];

for (const [name, report] of [
	...Object.entries(samples),
	["recent"] as const,
]) {
	const window = new Window({
		settings: { disableJavaScriptEvaluation: true },
	});
	const { document } = window;
	document.write(await Bun.file(join(root, "mac-assist.html")).text());
	for (const node of document.querySelectorAll("script, meta[http-equiv]"))
		node.remove();
	document.getElementById("status")!.setAttribute("hidden", "");
	const english = (text: string) => text;
	if (report) {
		document.getElementById("home")!.setAttribute("hidden", "");
		document.getElementById("label")!.textContent = "Sharing stopped";
		showReport(
			document.getElementById("did") as unknown as HTMLElement,
			report,
			english,
		);
	} else {
		document.getElementById("run")!.removeAttribute("hidden");
		showRecent(
			document.getElementById("recent") as unknown as HTMLElement,
			recent,
			english,
			{ blocked: false, run() {}, edit() {}, clear() {} },
		);
	}
	// The page has no app behind it: these buttons only show what each one does.
	const walk = report
		? ""
		: `<script>
for (const row of document.querySelectorAll("#recent li")) {
	const [edit, again] = row.querySelectorAll("button");
	const fill = () => (document.getElementById("prompt").value = row.querySelector("p").textContent);
	edit.onclick = () => { fill(); document.getElementById("prompt").focus(); };
	again.onclick = () => { fill(); document.getElementById("label").textContent = "Sample: starts like Run text"; };
}
document.querySelector("#recent .line button").onclick = () => (document.getElementById("recent").hidden = true);
</script>`;
	const file = join(root, "out", `preview-mac-steps-${name}.html`);
	await Bun.write(
		file,
		"<!doctype html>" +
			document.documentElement.outerHTML
				.replace("<head>", '<head><base href="../">')
				.replace("</body>", () => walk + "</body>"),
	);
	console.log(file);
	await window.happyDOM.close();
}
