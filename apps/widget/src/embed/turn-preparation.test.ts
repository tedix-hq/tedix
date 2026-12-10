import { expect, it, vi } from "vite-plus/test";
import { waitForTurnPreparation } from "./turn-preparation";

it("a stopped turn is not dispatched when the host answers late", async () => {
	let answer!: (value: string) => void;
	const host = new Promise<string>((resolve) => {
		answer = resolve;
	});
	const controller = new AbortController();
	const dispatch = vi.fn();
	const turn = waitForTurnPreparation(host, controller.signal).then(dispatch);
	controller.abort();
	await expect(turn).rejects.toMatchObject({ name: "AbortError" });
	answer("host context");
	await Promise.resolve();
	expect(dispatch).not.toHaveBeenCalled();
});
