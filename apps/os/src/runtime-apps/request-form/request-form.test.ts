import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { describe, expect, it } from "vite-plus/test";
import manifest from "./manifest.json";
// @ts-expect-error The app's server module is plain JavaScript.
import { App } from "./server.js";

function form() {
	const store = new Map<string, unknown>();
	const kv = {
		get: (key: string) => structuredClone(store.get(key)),
		put: (key: string, value: unknown) => void store.set(key, value),
		delete: (key: string) => store.delete(key),
		list: ({ prefix = "" }) =>
			[...store].filter(([key]) => key.startsWith(prefix)),
	};
	const grid = { kind: "sheet" as const, columns: ["Status"], rows: [] };
	const sheet = {
		revision: 1,
		content: { ...grid, workbook: workbookFromProjection(grid) },
	};
	const TEDIX = {
		outputsRead: async () => ({ revision: structuredClone(sheet) }),
		outputsWrite: async (_slot: string, { content }: { content: unknown }) => {
			sheet.content = OsOutputContentSchema.parse(content) as never;
			sheet.revision += 1;
		},
	};
	const as = (role: string, kind: string, id = kind) =>
		new App(
			{ storage: { kv } },
			{
				CONFIG: manifest.config,
				TEDIX,
				CALLER: {
					role,
					principal: { kind, id },
					...(kind === "share_session" && { guest: { name: "Robin" } }),
				},
			},
		);
	return {
		sheet,
		kv,
		builder: as("build", "user"),
		sender: (id = "visit-1") => as("use", "share_session", id),
	};
}

const request = (what = "Fix the door", id = crypto.randomUUID()) => ({
	id,
	answers: { what, contact: "robin@example.com" },
});

describe("request form app", () => {
	it("starts closed, and a sender cannot open it or read requests", async () => {
		const { builder, sender } = form();
		const guest = sender();
		expect(guest.submit(request())).toEqual({ error: "closed" });
		await expect(guest.setOpen({ open: true })).rejects.toThrow();
		await expect(guest.setup()).rejects.toThrow();
		await expect(guest.deliver()).rejects.toThrow();
		expect(() => guest.save({})).toThrow();
		await builder.setOpen({ open: true });
		guest.submit(request());
		expect(JSON.stringify(guest.form())).not.toContain("Fix the door");
	});

	it("adds each request once, as text, keeping the sheet's own columns", async () => {
		const { builder, sender, sheet, kv } = form();
		await builder.setOpen({ open: true });
		const first = request("=1+1");
		sender().submit(first);
		sender().submit(first);
		const waiting = kv.get(`pending:${first.id}`);
		await builder.deliver();
		// A write whose acknowledgement was lost is tried again.
		kv.put(`pending:${first.id}`, waiting);
		await builder.deliver();

		expect(sheet.content.columns).toEqual([
			"Status",
			"Sent at",
			"Sent by",
			"What do you need?",
			"Details",
			"How can we reach you?",
			"Request ID",
		]);
		expect(sheet.content.rows).toHaveLength(1);
		expect(sheet.content.rows[0]![2]).toBe("Robin");
		expect(sheet.content.workbook.sheets[0]!.rows[0]![3]).toMatchObject({
			input: "=1+1",
			format: { numberFormat: "text" },
		});
	});

	it("limits repeated sending and oversized answers", async () => {
		const { builder, sender } = form();
		await builder.setOpen({ open: true });
		const guest = sender();
		expect(guest.submit(request("x".repeat(2001)))).toEqual({
			error: "invalid",
		});
		for (let n = 0; n < 3; n += 1)
			expect(guest.submit(request())).toEqual({ sent: true });
		expect(guest.submit(request())).toEqual({ error: "limited" });
		// New visits are not a way around the limit for the whole form.
		const results = Array.from({ length: 40 }, (_, n) =>
			sender(`visit-${n + 2}`).submit(request()),
		);
		expect(results.filter((result) => "sent" in result)).toHaveLength(27);
	});
});
