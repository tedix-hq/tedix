import { describe, expect, it } from "vite-plus/test";
import { chatTaskSkill, copiedFromChat } from "./chat-task";

const chat = ["Give me the March costs for Northwind Oy: 4 120 € in total."];

describe("a chat saved as a repeatable task", () => {
	it("marks the chat's names, numbers and phrases in the shared text", () => {
		const marked = copiedFromChat(
			"1. Give me the costs.\n2. Compare Northwind with March. Keep A.",
			[...chat, "Put it in column A."],
		)
			.filter((part) => part.copied)
			.map((part) => part.text);
		expect(marked).toEqual(["Give me the", "Northwind", "March"]);
	});

	it("saves only what the person wrote, with the changing parts as inputs", () => {
		const skill = chatTaskSkill({
			title: "Monthly costs",
			summary: "A cost overview for one month.",
			steps: "Collect the costs\nTotal them",
			inputs: [
				{ label: "Month", kind: "text", description: "" },
				{ label: "Cost file", kind: "file", description: "" },
			],
		});
		expect(skill.inputSchema.required).toEqual(["month"]);
		expect(skill.inputSchema.properties).toHaveProperty(
			"cost_file.format",
			"file",
		);
		expect(JSON.stringify(skill)).not.toContain("Northwind");
	});
});
