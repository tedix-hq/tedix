import { expect, it, vi } from "vite-plus/test";
import { shareRead, withSharedReads } from "./shared-reads";

it("sends an identical read once per request and again after a write or a failure", async () => {
	const send = vi.fn(async () => ({ rows: [["old"]] }));
	const run = (sql: string, params: unknown[] = []) =>
		shareRead("raw", [{ sql, params }], send);
	const read = (id: string) =>
		run("select role from members where id = $1", [id]);

	await Promise.all([read("a"), read("a")]);
	expect(send).toHaveBeenCalledTimes(2);

	send.mockClear();
	await withSharedReads(async () => {
		const [first, second] = await Promise.all([
			read("a"),
			read("a"),
			read("b"),
		]);
		expect(send).toHaveBeenCalledTimes(2);
		first.rows[0]![0] = "changed by one caller";
		expect(second.rows).toEqual([["old"]]);

		await run("update members set role = $1", ["viewer"]);
		await read("a");
		expect(send).toHaveBeenCalledTimes(4);

		send.mockRejectedValueOnce(new Error("lost"));
		await expect(read("c")).rejects.toThrow("lost");
		await expect(read("c")).resolves.toEqual({ rows: [["old"]] });
	});
});
