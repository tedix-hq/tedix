import { afterEach, expect, setSystemTime, test } from "bun:test";
import { tabConfirm } from "./browser-confirm";

function tab() {
	let shown = "";
	const confirm = tabConfirm({
		update: (code) => (shown = code),
		onRow() {},
		bringForward() {},
		who: () => ({ name: "Iris", site: "example.com" }),
	});
	return {
		confirm,
		shown: () => shown,
		/** The address of Allow as the row shows it now. */
		allow: () => new URL(/"(https:[^"]+do=allow[^"]+)"/.exec(shown)![1]!),
	};
}
afterEach(() => void setSystemTime());
/** Past the moment in which a click still belongs to the page. */
const later = () => setSystemTime(Date.now() + 600);
const press = (text: string) => ({ step: { how: "press" as const, text } });

test("Allow answers only the question it was shown for", async () => {
	const { confirm, allow } = tab();
	const first = confirm.ask(press("Post"));
	const early = allow();
	later();
	confirm.cancel();
	expect(await first).toBe("gone");

	let answer = "";
	const second = confirm.ask(press("Buy now"), (value) => (answer = value));
	confirm.handle(allow());
	expect(answer).toBe("");
	later();
	confirm.handle(early);
	expect(answer).toBe("");
	expect(confirm.waiting).toBe(true);
	confirm.handle(allow());
	expect(await second).toBe("allow");
	expect(confirm.waiting).toBe(false);
});

test("a second question never takes the place of an open one", async () => {
	const { confirm, shown } = tab();
	const first = confirm.ask(press("Post"));
	expect(await confirm.ask(press("Delete"))).toBe("late");
	expect(shown()).toContain("“Post”");
	confirm.cancel();
	expect(await first).toBe("gone");
});

test("the page's words cannot reshape the question", () => {
	const { confirm, shown } = tab();
	void confirm.ask(press(`Buy\n\u202e</b>");alert(1)//${"x".repeat(200)}`));
	const text = JSON.parse(
		/confirm-text"\)\.textContent = (.+);/.exec(shown())![1]!,
	);
	expect(text).toMatch(/^Let Iris press “Buy .{1,60}…” on example\.com\?$/);
	expect(text).not.toMatch(/[\n\u202e]/);
	confirm.cancel();
});
