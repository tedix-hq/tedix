import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vite-plus/test";
import type { MachineAction } from "@/lib/machine-activity";
import type * as z from "zod";
import type { ListedMachineToolCallSchema } from "@tedix/api-contract/schemas/machines";
import { MachineActivity, MachineToolCallHistory } from "./machine-activity";

type ListedCall = z.infer<typeof ListedMachineToolCallSchema>;

const action = (overrides: Partial<MachineAction>): MachineAction => ({
	key: "a",
	kind: "read",
	target: "README.md",
	machine: "studio-mac",
	status: "done",
	text: "",
	cut: false,
	error: null,
	exitCode: null,
	change: null,
	callId: null,
	...overrides,
});

describe("MachineActivity", () => {
	it("folds several actions into one line and opens a row to its result", async () => {
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		await act(async () =>
			root.render(
				<ul>
					<MachineActivity
						loadFull={async () => ({
							status: "done",
							result: "the whole file",
						})}
						actions={[
							action({
								text: Array.from({ length: 20 }, (_, n) => `line ${n}`).join(
									"\n",
								),
								cut: true,
								callId: "call-1",
							}),
							action({
								key: "b",
								kind: "command",
								target: "bun test",
								text: "1 fail",
								exitCode: 1,
								queueWaitMs: 12_000,
							}),
						]}
					/>
				</ul>,
			),
		);
		const buttons = () => [...host.querySelectorAll("button")];
		const click = (text: string) =>
			act(async () =>
				buttons()
					.find((button) => button.textContent?.includes(text))
					?.click(),
			);
		expect(buttons()[0]?.textContent).toContain("Read 1 file, ran 1 command");
		expect(host.querySelectorAll("[data-slot=machine-action]")).toHaveLength(0);
		await click("Read 1 file, ran 1 command");
		const rows = host.querySelectorAll("[data-slot=machine-action]");
		expect(rows).toHaveLength(2);
		expect(rows[1]?.textContent).toContain("Exit 1");
		expect(rows[1]?.textContent).toContain("Waited 12 s");

		await click("README.md");
		expect(host.querySelectorAll("pre span")).toHaveLength(12);
		await click("Show more");
		expect(host.querySelectorAll("pre span")).toHaveLength(20);
		await click("Show full result");
		expect(host.querySelector("pre")?.textContent).toBe("the whole file");

		act(() => root.unmount());
		host.remove();
	});
});

describe("MachineToolCallHistory", () => {
	const call = (overrides: Partial<ListedCall>): ListedCall => ({
		callId: "c1",
		machine: "studio-mac",
		tool: "run_command",
		input: { command: "bun test" },
		status: "done",
		requestedBy: { type: "user", id: "u1" },
		createdAt: "2026-12-10T10:00:00.000Z",
		...overrides,
	});

	it("lists calls with status, opens one on click and shows an empty state", async () => {
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		await act(async () =>
			root.render(
				<MachineToolCallHistory
					calls={[
						call({}),
						call({ callId: "c2", status: "failed", error: "boom" }),
					]}
				/>,
			),
		);
		expect(host.textContent).toContain("Done");
		expect(host.textContent).toContain("Failed");
		expect(host.textContent).not.toContain("boom");
		await act(async () =>
			host.querySelectorAll<HTMLButtonElement>("li button")[1]?.click(),
		);
		expect(host.textContent).toContain("boom");
		await act(async () => root.render(<MachineToolCallHistory calls={[]} />));
		expect(host.textContent).toContain("No machine tool calls");
		await act(async () => root.unmount());
		host.remove();
	});
});
