import { afterEach, expect, it } from "vite-plus/test";
import kitSource from "../../../../plugins/tedix/skills/tedix-build-app/assets/ui-kit.js?raw";

afterEach(() => {
	document.head.replaceChildren();
	document.body.replaceChildren();
});

it("never turns text into HTML", () => {
	const ui = new Function(`${kitSource}\nreturn ui;`)() as {
		el: (tag: string, props?: object) => HTMLElement;
	};
	const node = ui.el("p", { text: "<b>x</b>" });
	expect(node.textContent).toBe("<b>x</b>");
	expect(node.querySelector("b")).toBeNull();
});
