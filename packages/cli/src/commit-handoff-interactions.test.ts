import { describe, expect, test } from "bun:test";
import { pendingHandoffs } from "./commit-handoff-interactions";
import type { HandoffRoute } from "./commit-handoff-routes";
import type { ReadJson } from "./hooks/cli-json-read";
import type { JsonObject } from "./hooks/hook-json";

const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WORK = uuid(901);
const route: HandoffRoute = {
	workspace: "fixture",
	organization: "org_fixture",
	receiverId: uuid(902),
	repository: "https://example.invalid/repo.git",
	projectId: uuid(903),
	session: "codex:fixture",
	cwd: "/fixture",
};

function transfer(n: number): JsonObject {
	return {
		id: uuid(n),
		kind: "handoff",
		version: 1,
		state: "open",
		workItemId: WORK,
		requestedFromType: "external_agent",
		requestedFromId: route.receiverId,
		metadata: {
			schema: "commit-handoff-v1",
			partIds: [uuid(500 + n)],
			manifest: {
				version: 1,
				workItemId: WORK,
				projectId: route.projectId,
				repository: route.repository,
				sourceCommit: "a".repeat(40),
				sha256: "b".repeat(64),
				size: 10,
				parts: 1,
				checks: `checks ${n}`,
			},
		},
	};
}

/** Copy of a complete request with one dotted field changed or left out. */
function altered(request: JsonObject, path: string, value?: unknown) {
	const copy = structuredClone(request);
	const keys = path.split(".");
	const last = keys.pop()!;
	const parent = keys.reduce((node, key) => node[key], copy);
	if (value === undefined) delete parent[last];
	else parent[last] = value;
	return copy;
}

function server(pages: JsonObject[], details: JsonObject[] = []) {
	const detailReads: string[] = [];
	const cursors: unknown[] = [];
	const load = { active: 0, peak: 0 };
	const read: ReadJson = async (args) => {
		if (args.includes("interaction-audit-list")) {
			cursors.push(JSON.parse(args[args.indexOf("--input") + 1]!).cursor);
			return pages[cursors.length - 1]!;
		}
		const id = args[args.indexOf("interaction-get") + 1]!;
		detailReads.push(id);
		load.peak = Math.max(load.peak, ++load.active);
		await Bun.sleep(1);
		load.active--;
		return { request: details.find((request) => request.id === id) };
	};
	return { read, detailReads, cursors, load };
}

const page = (requests: JsonObject[], rest: JsonObject = {}) => ({
	data: requests.map((request) => ({ request })),
	hasMore: false,
	...rest,
});

describe("pendingHandoffs", () => {
	test("lists complete transfers across pages without detail reads", async () => {
		const other = altered(transfer(3), "requestedFromId", uuid(904));
		const s = server([
			page([transfer(1), other], { hasMore: true, nextCursor: "next" }),
			page([transfer(1), transfer(2)]),
		]);
		expect(await pendingHandoffs(s.read, route)).toEqual(
			[1, 2].map((n) => ({
				path: uuid(n),
				manifest: transfer(n).metadata.manifest,
			})),
		);
		expect(s.detailReads).toEqual([]);
		expect(s.cursors).toEqual([undefined, "next"]);
	});

	test("reads each incomplete transfer once, a few at a time, in order", async () => {
		const paths = [
			"kind",
			"version",
			"workItemId",
			"metadata.partIds",
			"metadata.manifest",
			"metadata.manifest.checks",
		];
		const details = paths.map((_, i) => transfer(i + 1));
		const rows = paths.map((path, i) => altered(details[i]!, path));
		const s = server([page([...rows, transfer(7), ...rows])], details);
		const listed = await pendingHandoffs(s.read, route);
		expect(listed.map(({ path }) => path)).toEqual(
			[1, 2, 3, 4, 5, 6, 7].map(uuid),
		);
		expect(listed[5]!.manifest.checks).toBe("checks 6");
		expect([...s.detailReads].sort()).toEqual(details.map(({ id }) => id));
		expect(s.load.peak).toBe(4);
	});

	test.each([
		["id", "not-a-uuid"],
		["kind", "coordination"],
		["version", "1"],
		["workItemId", uuid(905)],
		["metadata.partIds", []],
		["metadata.partIds", ["not-a-uuid"]],
		["metadata.manifest", "text"],
		["metadata.manifest.version", 2],
		["metadata.manifest.projectId", uuid(905)],
		["metadata.manifest.repository", "https://example.invalid/other.git"],
	])("rejects a listed transfer with a wrong %s (%p)", async (path, value) => {
		const s = server([page([altered(transfer(1), path, value)])]);
		await expect(pendingHandoffs(s.read, route)).rejects.toThrow();
		expect(s.detailReads).toEqual([]);
	});

	test("rejects an incomplete transfer whose detail belongs elsewhere", async () => {
		const s = server(
			[page([altered(transfer(1), "metadata.manifest")])],
			[altered(transfer(1), "requestedFromId", uuid(904))],
		);
		await expect(pendingHandoffs(s.read, route)).rejects.toThrow(
			"Invalid commit handoff request",
		);
	});

	test("rejects a broken inbox, a missing cursor and an endless listing", async () => {
		await expect(
			pendingHandoffs(server([{ hasMore: false }]).read, route),
		).rejects.toThrow("Invalid handoff inbox");
		await expect(
			pendingHandoffs(server([page([], { hasMore: true })]).read, route),
		).rejects.toThrow("Incomplete handoff inbox cursor");
		const endless = Array.from({ length: 11 }, () =>
			page([], { hasMore: true, nextCursor: "again" }),
		);
		await expect(pendingHandoffs(server(endless).read, route)).rejects.toThrow(
			"exceeds ten pages",
		);
	});
});
