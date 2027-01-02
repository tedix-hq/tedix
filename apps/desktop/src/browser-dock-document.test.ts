import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { readBrowserAccount, readBrowserDock } from "./browser-dock-document";

test("the tab strip keeps a tedi's tab across chats only for its signed-in account", async () => {
	const window = new Window();
	try {
		const { document } = window;
		document.body.innerHTML = `
			<span data-tedix-browser-person="robin" data-tedix-browser-organization="org"></span>
			<span data-tedix-person-browser-chat="other-chat"></span>
		`;
		const account = JSON.stringify(["org", "robin"]);
		const dock = {
			live: false,
			inChat: false,
			recording: false,
			selected: 1,
			tabs: [
				{
					key: 1,
					title: "Iris",
					origin: "https://example.org",
					loading: false,
					recording: false,
					icon: null,
					account,
					tedi: true as const,
				},
			],
			cramped: false,
			floating: false,
		};
		const read = () => {
			window.eval(`(${readBrowserDock.toString()})({
				...${JSON.stringify(dock)},
				account: (${readBrowserAccount.toString()})()
			})`);
			return JSON.parse(
				document.documentElement.getAttribute("data-tedix-person-browser")!,
			);
		};
		expect(read()).toMatchObject({
			selected: 1,
			tabs: [{ key: 1, title: "Iris" }],
		});
		document.querySelector("[data-tedix-person-browser-chat]")!.remove();
		expect(read()).toMatchObject({
			selected: 1,
			tabs: [{ key: 1, title: "Iris" }],
		});
		document
			.querySelector("[data-tedix-browser-person]")!
			.setAttribute("data-tedix-browser-person", "kai");
		expect(read()).toMatchObject({ selected: null, tabs: [] });
	} finally {
		await window.happyDOM.close();
	}
});
