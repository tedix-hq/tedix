import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
	consumeStepUpIntentRecord,
	readDescopeContinuation,
	resetStepUpContinuationForTest,
	resolveStepUpResume,
	STEP_UP_INTENT_STORAGE_KEY,
	STEP_UP_INTENT_TTL_MS,
	STEP_UP_RESUME_EXPIRED_MESSAGE,
	STEP_UP_RESUME_INCOMPLETE_MESSAGE,
	writeStepUpIntent,
} from "./step-up-continuation";

const RETURN_URL =
	"https://acme.os.tedix.dev/admin/api-keys?code=bcff601d&descope-login-flow=step-up%7C%23%7C3IRCjtEodoh1Hvpl8dxBv15VKf7_11.end";

function memoryStorage(): Storage {
	const map = new Map<string, string>();
	return {
		get length() {
			return map.size;
		},
		clear: () => map.clear(),
		key: (index: number) => [...map.keys()][index] ?? null,
		getItem: (key: string) => map.get(key) ?? null,
		setItem: (key: string, value: string) => void map.set(key, value),
		removeItem: (key: string) => void map.delete(key),
	};
}

beforeEach(() => {
	resetStepUpContinuationForTest();
});

it("empties the pending intent on read, so a reload cannot replay it", () => {
	const storage = memoryStorage();
	writeStepUpIntent(storage, {
		key: "admin-api-keys:create",
		payload: { name: "CI" },
		createdAt: 1_000,
	});
	expect(consumeStepUpIntentRecord(storage)?.key).toBe("admin-api-keys:create");
	expect(storage.getItem(STEP_UP_INTENT_STORAGE_KEY)).toBeNull();
	resetStepUpContinuationForTest();
	expect(consumeStepUpIntentRecord(storage)).toBeNull();
});

describe("resolveStepUpResume", () => {
	const continuation = readDescopeContinuation(RETURN_URL);
	const record = {
		key: "admin-api-keys:create",
		payload: { name: "CI" },
		createdAt: 1_000,
	};

	it("does not replay an intent whose challenge never came back", () => {
		expect(
			resolveStepUpResume({
				key: "admin-api-keys:create",
				record,
				continuation: null,
				now: 1_500,
			}),
		).toEqual({ kind: "failed", message: STEP_UP_RESUME_INCOMPLETE_MESSAGE });
	});

	it("refuses a stale intent instead of replaying it", () => {
		expect(
			resolveStepUpResume({
				key: "admin-api-keys:create",
				record,
				continuation,
				now: 1_000 + STEP_UP_INTENT_TTL_MS + 1,
			}),
		).toEqual({ kind: "failed", message: STEP_UP_RESUME_EXPIRED_MESSAGE });
	});

	it("does not replay another operation's intent", () => {
		expect(
			resolveStepUpResume({
				key: "admin-api-keys:rotate",
				record,
				continuation,
				now: 1_500,
			}),
		).toEqual({ kind: "idle" });
	});
});
