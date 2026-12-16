import { expect, it } from "vite-plus/test";
import { HomeRunSteering } from "./run-steering";

it("releases only the finished run's key and does not recreate it on withdraw", () => {
	const values = new Map<string, unknown>();
	const steering = new HomeRunSteering({
		get: <T>(key: string) => values.get(key) as T | undefined,
		put: (key, value) => values.set(key, value),
		delete: (key) => values.delete(key),
	});
	const enqueue = {
		action: "enqueue",
		runId: "finished",
		sessionKey: "conversation",
		id: "follow-up",
		content: "Check the latest numbers",
	} as const;
	steering.control(enqueue);
	steering.control({ ...enqueue, runId: "active" });
	expect(values.has("home-run-steering:finished")).toBe(true);

	steering.release("finished");
	expect(values.has("home-run-steering:finished")).toBe(false);
	expect(values.has("home-run-steering:active")).toBe(true);

	expect(
		steering.control({
			action: "withdraw",
			runId: "finished",
			sessionKey: "conversation",
		}),
	).toEqual([]);
	expect(values.has("home-run-steering:finished")).toBe(false);
});
