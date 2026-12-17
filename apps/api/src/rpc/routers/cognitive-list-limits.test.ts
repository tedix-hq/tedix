import { createRouterClient } from "@orpc/server";
import { searchKnowledge } from "@tedix/db/queries/cognitive/knowledge-entries";
import { listMuscleMemory } from "@tedix/db/queries/cognitive/muscle-memory";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { knowledgeList } from "./cognitive-knowledge";
import { muscleList } from "./cognitive-muscle";

vi.mock("@tedix/db/queries/cognitive/knowledge-entries", () => ({
	searchKnowledge: vi.fn().mockResolvedValue([]),
}));
vi.mock("@tedix/db/queries/cognitive/muscle-memory", () => ({
	listMuscleMemory: vi.fn().mockResolvedValue([]),
}));

const context = {
	authType: "apikey",
	apiKey: {
		id: "api-key-1",
		name: "test",
		organizationId: "org-1",
		scopes: ["*"],
	},
	db: {},
	env: { ENVIRONMENT: "test" },
	headers: new Headers(),
	organizationId: "org-1",
} as BaseContext;

const client = createRouterClient({ knowledgeList, muscleList }, { context });

describe("cognitive list limits", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each([-1, 0, 2.5, 201, 100_000])(
		"rejects limit %s before querying either list",
		async (limit) => {
			await expect(client.knowledgeList({ limit })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			await expect(
				client.muscleList({ tediId: "tedi-1", includeUnproven: true, limit }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(searchKnowledge).not.toHaveBeenCalled();
			expect(listMuscleMemory).not.toHaveBeenCalled();
		},
	);

	it.each([undefined, 1, 100, 200])(
		"passes limit %s through to both queries",
		async (limit) => {
			const pagination = limit === undefined ? {} : { limit };
			await expect(client.knowledgeList(pagination)).resolves.toEqual({
				entries: [],
			});
			await expect(
				client.muscleList({ tediId: "tedi-1", ...pagination }),
			).resolves.toEqual({ entries: [] });
			expect(searchKnowledge).toHaveBeenCalledWith(context.db, "org-1", "%", {
				limit,
			});
			expect(listMuscleMemory).toHaveBeenCalledWith(
				context.db,
				"org-1",
				"tedi-1",
				{
					includeUnproven: false,
					kind: undefined,
					limit,
				},
			);
		},
	);
});
