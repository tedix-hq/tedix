import { describe, expect, test } from "bun:test";
import {
	renderReadinessCounts,
	renderWorkItemsTable,
	workItemHolderLabel,
} from "./work-render";

/**
 * `work list` used to print ID, KIND, DISPOSITION, RISK, PRI and TITLE — every
 * one of them a property of the record, none of them the question a second
 * agent arrives with, which is "is anybody in this right now". Finding that out
 * cost one `work attempts <id>` call per row, so nobody did it.
 */
describe("workItemHolderLabel", () => {
	test("keeps the harness prefix and clips the uuid", () => {
		expect(
			workItemHolderLabel({
				agentSession: "codex:01a0b1ad-b41d-7b22-acfd-61bba4daa3af",
				executorId: "agent:5eed0032",
			}),
		).toBe("codex:01a0b1ad");
		expect(
			workItemHolderLabel({
				agentSession: "claude-code:e477883d-1312-447b-b9eb-94791881f794",
				executorId: "agent:5eed0032",
			}),
		).toBe("claude-code:e477883d");
	});

	test("falls back to the executor when there is no session key", () => {
		expect(
			workItemHolderLabel({ agentSession: null, executorId: "tedi-cto" }),
		).toBe("tedi-cto");
	});

	test("renders an em dash when nobody holds it", () => {
		expect(workItemHolderLabel(null)).toBe("—");
		expect(workItemHolderLabel(undefined)).toBe("—");
	});

	test("never returns empty, so a column cannot silently vanish", () => {
		expect(workItemHolderLabel({})).toBe("held");
		expect(workItemHolderLabel({ agentSession: "", executorId: "" })).toBe(
			"held",
		);
	});

	test("survives a session key with no colon", () => {
		const label = workItemHolderLabel({ agentSession: "bare-session-key" });
		expect(label.length).toBeGreaterThan(0);
		expect(label.length).toBeLessThanOrEqual(22);
	});
});

describe("renderWorkItemsTable", () => {
	const row = {
		id: "5eed0036-0000-4000-8000-000000000036",
		workKind: "coding",
		disposition: "accepted",
		riskLevel: "medium",
		priority: "normal",
		title: "Give work list the executor and live-attempt state it omits",
	};

	test("fits titles to a narrow terminal and shows them whole when piped or wide", () => {
		const title = "A".repeat(30) + " " + "B".repeat(80);
		const long = { ...row, title };
		const rows = (width?: number) =>
			renderWorkItemsTable([long], { enabled: false }, width).split("\n")[1]!;
		expect(rows(100)).toContain("…");
		expect(rows(100).length).toBeLessThanOrEqual(100);
		expect(rows(250)).toContain(title);
		expect(rows(undefined)).toContain(title);
	});

	test("shows HOLDER instead of PRI", () => {
		const table = renderWorkItemsTable([row], { enabled: false });
		expect(table).toContain("HOLDER");
		expect(table).not.toContain("PRI ");
	});

	test("names the holder when one exists", () => {
		const table = renderWorkItemsTable(
			[
				{
					...row,
					activeAttempt: {
						agentSession: "codex:01a0b1ad-b41d-7b22-acfd-61bba4daa3af",
						executorId: "agent:5eed0032",
					},
				},
			],
			{ enabled: false },
		);
		expect(table).toContain("codex:01a0b1ad");
	});

	test("an unheld row reads as unheld rather than blank", () => {
		const table = renderWorkItemsTable([{ ...row, activeAttempt: null }], {
			enabled: false,
		});
		expect(table).toContain("—");
	});

	test("tolerates a server that does not report holders at all", () => {
		// Field absent, not null: an older gateway. Must not throw or print
		// "undefined".
		const table = renderWorkItemsTable([row], { enabled: false });
		expect(table).not.toContain("undefined");
		expect(table).toContain(row.title.slice(0, 20));
		expect(table).not.toContain("READINESS");
	});

	test("shows readiness, with the reason for Work that cannot start", () => {
		const table = renderWorkItemsTable(
			[
				{ ...row, readiness: { state: "ready", ready: true, reason: null } },
				{
					...row,
					readiness: {
						state: "not_before",
						ready: false,
						reason: "Waits for its start date, 2026-12-10T09:00:00Z.",
					},
				},
			],
			{ enabled: false },
		);
		expect(table).toContain("READINESS");
		expect(table).toMatch(/\bready$/m);
		expect(table).toContain(
			"not_before: Waits for its start date, 2026-12-10T09:00:00Z.",
		);
		expect(
			renderReadinessCounts({ ready: 2, notReady: 119, truncated: false }),
		).toContain("2 ready, 119 not ready of 121 accepted");
	});
});
