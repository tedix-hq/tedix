/**
 * Writes the Control Mac panel as it looks after a task, with sample data, to
 * open in any browser: `bun scripts/preview-mac-steps.ts`. Nothing on the Mac
 * is read or controlled.
 */
import { join } from "node:path";
import { Window } from "happy-dom";
import { type MacReport, showReport } from "../src/mac-steps";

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

for (const [name, report] of Object.entries(samples)) {
	const window = new Window({
		settings: { disableJavaScriptEvaluation: true },
	});
	const { document } = window;
	document.write(await Bun.file(join(root, "mac-assist.html")).text());
	for (const node of document.querySelectorAll("script, meta[http-equiv]"))
		node.remove();
	document.getElementById("home")!.setAttribute("hidden", "");
	document.getElementById("status")!.setAttribute("hidden", "");
	document.getElementById("label")!.textContent = "Sharing stopped";
	showReport(
		document.getElementById("did") as unknown as HTMLElement,
		report,
		(english) => english,
	);
	const file = join(root, "out", `preview-mac-steps-${name}.html`);
	await Bun.write(
		file,
		"<!doctype html>" +
			document.documentElement.outerHTML.replace(
				"<head>",
				'<head><base href="../">',
			),
	);
	console.log(file);
	await window.happyDOM.close();
}
