import { expect, test } from "bun:test";
import { macTakeover } from "./mac-takeover";

test("moving the pointer during the check does not cancel a pressed Continue, a click does", async () => {
	const pause = macTakeover(() => {});
	pause.input(false);
	expect(
		await pause.resume(true, async () => {
			pause.input(true);
			return true;
		}),
	).toBe(true);
	pause.input(false);
	expect(
		await pause.resume(true, async () => {
			pause.input(false);
			return true;
		}),
	).toBe(false);
	pause.clear();
});
