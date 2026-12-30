import type { OsChatSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import {
	ChatScheduleRepeatFields,
	chatRepeatDraft,
	chatRepeatEdit,
} from "./chat-schedule-repeat-fields";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("loads the saved local time and submits the selected days and edited time", () => {
	const calendarRepeat = {
		frequency: "weekly",
		days: [1, 2, 3, 4, 5],
		time: "09:00",
	} as const;
	const item: OsChatSchedule = {
		id: crypto.randomUUID(),
		kind: "task",
		text: "Check the count.",
		calendarRepeat: { ...calendarRepeat, days: [...calendarRepeat.days] },
		repeatMinutes: null,
		nextRunAt: "2027-03-29T07:00:00Z",
		paused: false,
		timeZone: "Europe/Berlin",
	};
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	function Form() {
		const [value, setValue] = useState(() => chatRepeatDraft(item));
		return (
			<>
				<ChatScheduleRepeatFields
					value={value}
					timeZone="Europe/Berlin"
					onChange={setValue}
				/>
				<output>{JSON.stringify(chatRepeatEdit(item, value))}</output>
			</>
		);
	}
	try {
		act(() => root.render(<Form />));
		expect(host.querySelector('button[aria-label="Repeat"]')?.textContent).toBe(
			"Weekly",
		);
		expect(host.textContent?.match(/On these days/g)).toEqual([
			"On these days",
		]);
		const time = host.querySelector<HTMLInputElement>('input[type="time"]')!;
		expect(time.value).toBe("09:00");
		expect(host.querySelector("output")?.textContent).toBe("{}");
		for (const day of ["1", "3", "4"]) {
			const checkbox = host.querySelector<HTMLInputElement>(
				`input[type="checkbox"][value="${day}"]`,
			);
			expect(checkbox?.checked).toBe(true);
			act(() => checkbox!.click());
		}
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(time, "10:30");
			time.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(JSON.parse(host.querySelector("output")!.textContent!)).toEqual({
			calendarRepeat: { frequency: "weekly", days: [2, 5], time: "10:30" },
		});
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});
