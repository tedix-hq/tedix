import "@tedix/db/test/register-mocked-d1-client";
import { describe, expect, it, vi } from "vite-plus/test";
import { extractWorkTaskFeatures } from "./work-task-features";

vi.mock("./unrouted-model-egress", () => ({
	organizationModelEnv: (env: unknown) => env,
	modelEnvOrganization: () => undefined,
}));
vi.mock("./jev-judgment", async () => ({
	executeJevJudgment: (await import("../lib/clef-binding.test-fixture"))
		.clefOnTestBinding,
}));

const work = {
	orgId: "org-1",
	title: "Add an API route",
	description: "Change the routers and the contract.",
	workKind: "coding",
	tags: [],
};

const db = {} as never;

function clefEnv(run: (...args: unknown[]) => unknown) {
	const AI = { run: vi.fn(run) };
	return { env: { AI } as never, AI };
}

const choice = (answer: string, probability: number) => ({
	type: "choice",
	choice: answer,
	probabilities: { [answer]: probability },
	confidence: probability,
});

describe("extractWorkTaskFeatures", () => {
	it("returns the validated features Clef reads and asks the three closed questions", async () => {
		const { env, AI } = clefEnv(async () => ({
			model: "clef-flash",
			usage: { input_tokens: 10, output_tokens: 3 },
			answers: {
				difficulty: choice("hard", 0.8),
				area: choice("api", 0.9),
				size: choice("unknown", 0.9),
			},
		}));
		expect(await extractWorkTaskFeatures(env, db, work)).toEqual({
			difficulty: "hard",
			area: "api",
			size: null,
		});
		const [, request] = AI.run.mock.calls[0]!;
		expect(Object.keys((request as { questions: object }).questions)).toEqual([
			"difficulty",
			"area",
			"size",
		]);
	});

	it("leaves a feature null when Clef is unsure of it", async () => {
		const { env } = clefEnv(async () => ({
			answers: {
				difficulty: choice("general", 0.4),
				area: choice("tedix-os", 0.9),
				size: choice("small", 0.9),
			},
		}));
		expect(await extractWorkTaskFeatures(env, db, work)).toEqual({
			difficulty: null,
			area: "tedix-os",
			size: "small",
		});
	});

	it("returns null when the model fails, is malformed or answers outside the questions", async () => {
		const failing = clefEnv(async () => {
			throw new Error("model down");
		});
		expect(await extractWorkTaskFeatures(failing.env, db, work)).toBeNull();
		const empty = clefEnv(async () => ({ answers: {} }));
		expect(await extractWorkTaskFeatures(empty.env, db, work)).toBeNull();
		const offMenu = clefEnv(async () => ({
			answers: {
				difficulty: choice("hard", 0.9),
				area: choice("not-an-area", 0.9),
				size: choice("small", 0.9),
			},
		}));
		expect(await extractWorkTaskFeatures(offMenu.env, db, work)).toBeNull();
	});
});
