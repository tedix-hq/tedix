import { describe, expect, it } from "vite-plus/test";
import { classifyLiveDrift } from "./check-live-drift";
import type { SchemaDescription } from "./schema-description";
import type { SchemaColumn } from "./schema-introspection";

const messages = "tedi_email_messages";

function idColumn(notNull: boolean): SchemaColumn {
	return {
		name: "id",
		type: "TEXT",
		notNull,
		defaultValue: null,
		primaryKey: 1,
	};
}

function schema(...tables: SchemaDescription["tables"]): SchemaDescription {
	return { tables, indexes: [], objects: [] };
}

describe("live drift verdicts with acknowledgements", () => {
	it("reports the reviewed difference as acknowledged rather than current", () => {
		const declared = schema({ name: messages, columns: [idColumn(false)] });
		const live = schema({ name: messages, columns: [idColumn(true)] });

		expect(classifyLiveDrift(declared, live)).toMatchObject({
			verdict: "acknowledged",
			message: expect.stringContaining(`${messages}.id`),
		});
	});

	it("blocks other properties, columns, and tables alongside an acknowledged difference", () => {
		const thread = { ...idColumn(false), name: "thread_id", primaryKey: 0 };
		const declared = schema(
			{ name: messages, columns: [idColumn(false), thread] },
			{ name: "organizations", columns: [idColumn(false)] },
		);
		const live = schema(
			{
				name: messages,
				columns: [
					{ ...idColumn(true), type: "INTEGER" },
					{ ...thread, notNull: true },
				],
			},
			{ name: "organizations", columns: [idColumn(true)] },
		);

		expect(classifyLiveDrift(declared, live)).toMatchObject({
			verdict: "drift",
			differences: [
				{ table: messages, column: "id", field: "type" },
				{ table: messages, column: "thread_id", field: "notNull" },
				{ table: "organizations", column: "id", field: "notNull" },
			],
		});
	});

	it("blocks when live is looser than declared on the acknowledged column", () => {
		const declared = schema({ name: messages, columns: [idColumn(true)] });
		const live = schema({ name: messages, columns: [idColumn(false)] });

		expect(classifyLiveDrift(declared, live)).toMatchObject({
			verdict: "drift",
			differences: [
				{ table: messages, column: "id", field: "notNull", actual: "false" },
			],
		});
	});

	it("blocks and identifies a stale entry while another acknowledgement still applies", () => {
		const unchanged = { name: messages, columns: [idColumn(false)] };
		const declared = schema(unchanged, {
			name: "tedi_email_threads",
			columns: [idColumn(false)],
		});
		const live = schema(unchanged, {
			name: "tedi_email_threads",
			columns: [idColumn(true)],
		});

		expect(classifyLiveDrift(declared, live)).toMatchObject({
			verdict: "drift",
			differences: [],
			message: expect.stringContaining(`${messages}.id`),
		});
	});

	it("reports a dropped acknowledged column as structural drift rather than a stale entry", () => {
		const thread = { ...idColumn(true), name: "thread_id" };
		const declared = schema({
			name: messages,
			columns: [idColumn(false), thread],
		});
		const live = schema({ name: messages, columns: [thread] });

		expect(classifyLiveDrift(declared, live)).toMatchObject({
			verdict: "drift",
			differences: [{ kind: "missing_column", table: messages, column: "id" }],
			message: expect.not.stringMatching(/stale acknowledgement/i),
		});
	});
});
