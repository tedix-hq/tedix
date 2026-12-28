import { expect, test } from "bun:test";
import { delegationsSource } from "./cli-status-command";

/** Runs the gateway program over a roster served two agents to a page. */
async function labels(agentId: string, failAt?: number) {
	const roster = ["first", "second", "third", "fourth", "fifth"];
	const offsets: number[] = [];
	const home = {
		read_child_run_tree: async () => ({
			tree: {
				nodes: [
					{
						label: "Root",
						children: [{ delegatedTediId: agentId, label: "Child" }],
					},
				],
			},
		}),
	};
	const tedis = {
		list_tedis: async ({ offset }: { offset: number }) => {
			offsets.push(offset);
			if (offset === failAt) throw new Error("unavailable");
			const start = (offset / 100) * 2;
			return {
				data: roster
					.slice(start, start + 2)
					.map((id) => ({ id, slug: `${id}-slug` })),
				pagination: { hasMore: start + 2 < roster.length },
			};
		},
	};
	const program = new Function(
		"home",
		"tedis",
		`return (${delegationsSource("conversation")})()`,
	);
	const { tree } = await program(home, tedis);
	return { name: tree.nodes[0].children[0].label, offsets };
}

test("names a nested agent from a later page and stops there", async () => {
	expect(await labels("third")).toEqual({
		name: "third-slug",
		offsets: [0, 100],
	});
});

test("reads one page when it already has the agent", async () => {
	expect(await labels("second")).toEqual({
		name: "second-slug",
		offsets: [0],
	});
});

test("keeps the label when the agent is not listed", async () => {
	expect(await labels("gone")).toEqual({
		name: "Child",
		offsets: [0, 100, 200],
	});
});

test("keeps the label when a lookup fails", async () => {
	expect(await labels("third", 0)).toEqual({ name: "Child", offsets: [0] });
	expect(await labels("fifth", 100)).toEqual({
		name: "Child",
		offsets: [0, 100],
	});
});
