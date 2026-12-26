import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	MachineApprovalReview,
	redactMachineApproval,
} from "./machine-approval-review";

const payload = {
	kind: "mcp_machine_tool_call",
	principalId: "agent-42",
	riskTier: "high_impact_write",
	descriptor: {
		mount: { sourceToolId: "delete_record", endpoint: "records/delete" },
	},
	args: {
		resourceId: "record-7",
		password: "short",
		nested: { token: "hidden", title: "Visible title" },
		authorization: "Bearer abcdefghijklmnopqrstuvwxyz",
	},
};
describe("machine approval review", () => {
	it("does not suggest a profile from a pending request", () => {
		const markup = renderToStaticMarkup(
			<MachineApprovalReview
				payload={{
					kind: "home_machine_write",
					call: {
						machine: "Laptop",
						tool: "run_command",
						input: { command: "pwd" },
					},
				}}
			/>,
		);
		expect(markup).not.toContain("Routine inspection");
	});
	it("shows the machine, operation, risk and meaningful arguments while hiding credential values", () => {
		const markup = renderToStaticMarkup(
			<MachineApprovalReview payload={payload} />,
		);
		for (const text of [
			"agent-42",
			"delete_record",
			"records/delete",
			"high impact write",
			"record-7",
			"Visible title",
			"[redacted]",
		])
			expect(markup).toContain(text);
		const argsDump = markup.slice(markup.indexOf("<pre"));
		for (const secret of ["short", "hidden", "abcdefghijklmnopqrstuvwxyz"])
			expect(argsDump).not.toContain(secret);
		expect(JSON.stringify(redactMachineApproval(payload))).not.toContain(
			"abcdefghijklmnopqrstuvwxyz",
		);
	});
	it("shows Unknown for missing Home machine and tool details", () => {
		const markup = renderToStaticMarkup(
			<MachineApprovalReview
				payload={{ kind: "home_machine_write", call: { input: {} } }}
			/>,
		);
		expect(markup).toContain("Computer: Unknown");
		expect(markup).toContain("Tool: Unknown");
		expect(markup).toContain("Operation: Unknown");
	});
});
