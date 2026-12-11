import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { machineActionsFromEvents } from "@/lib/machine-activity";
import { MachineActivity } from "./machine-activity";

const events = [
	{
		kind: "tool.started",
		toolCallId: "c1",
		payload: {
			name: "run_machine_command",
			arguments: { machine: "Studio", command: "bun test" },
		},
	},
	{
		kind: "tool.completed",
		toolCallId: "c1",
		payload: {
			name: "run_machine_command",
			resultPreview: {
				kind: "machine_tool_result",
				machine: "Studio",
				tool: "run_command",
				status: "expired",
				error: "Studio is offline or asleep, so nothing ran.",
				offerLabel: "Run on a cloud computer",
				offerTask: "bun test",
			},
		},
	},
];

describe("offline machine offer", () => {
	it("shows a card whose button sends the command to a cloud computer once", async () => {
		const actions = machineActionsFromEvents(events);
		expect(actions[0]?.cloudOffer).toBe("bun test");
		const onRunInCloud = vi.fn();
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		await act(async () =>
			root.render(
				<ul>
					<MachineActivity actions={actions} onRunInCloud={onRunInCloud} />
				</ul>,
			),
		);
		const button = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Run on a cloud computer",
		);
		expect(button).toBeTruthy();
		await act(async () => button?.click());
		expect(onRunInCloud).toHaveBeenCalledExactlyOnceWith("bun test", "Studio");
		expect(host.querySelector('[data-slot="cloud-computer-offer"]')).toBeNull();
		await act(async () => root.unmount());
	});
});
