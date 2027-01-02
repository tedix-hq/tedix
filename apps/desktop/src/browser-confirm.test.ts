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

test("Allow answers only the question it was shown for", async () => {
	const { confirm, allow } = tab();
	const first = confirm.ask();
	const early = allow();
	later();
	confirm.cancel();
	expect(await first).toBe("gone");

	const second = confirm.ask();
	confirm.handle(allow());
	expect(confirm.waiting).toBe(true);
	later();
	confirm.handle(early);
	expect(confirm.waiting).toBe(true);
	confirm.handle(allow());
	expect(await second).toBe("allow");
	expect(confirm.waiting).toBe(false);
});

test("a second question never takes the place of an open one", async () => {
	const { confirm, shown } = tab();
	const first = confirm.ask();
	expect(await confirm.ask()).toBe("late");
	expect(shown()).toContain("record up to 30 minutes");
	confirm.cancel();
	expect(await first).toBe("gone");
});
