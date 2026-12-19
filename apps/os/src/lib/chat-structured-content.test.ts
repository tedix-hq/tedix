import { expect, it } from "vite-plus/test";
import { splitJsonSegments } from "./chat-structured-content";

it("keeps a 200 KB unfinished payload as text without rescanning each opener", () => {
	const prefix = `{"data":${"[".repeat(10_000)}"`;
	const text = prefix + "x".repeat(200_000 - prefix.length);

	const start = performance.now();
	const segments = splitJsonSegments(text);
	expect(performance.now() - start).toBeLessThan(500);
	expect(segments).toEqual([{ kind: "text", text }]);
});

it("recovers completed JSON after broken syntax while leaving code spans alone", () => {
	const value = { data: ['a "quoted" ] value \\', 1e-10, true, false, null] };
	const raw = JSON.stringify(value);
	const prefix = `Prose \`${raw}\`\n\`\`\`json\n${raw}\n\`\`\`\n["unfinished `;
	const mcp = JSON.stringify([{ type: "text", text: "Tool result" }]);

	expect(splitJsonSegments(`${prefix}${raw}] then ${mcp}`, 2)).toEqual([
		{ kind: "text", text: prefix },
		{ kind: "json", raw, value },
		{ kind: "text", text: "] then " },
		{ kind: "mcp_text", raw: mcp, text: "Tool result" },
	]);
});

it("finds the valid array inside balanced containers with a late syntax error", () => {
	const raw = `[${"0,".repeat(2_000)}0]`;
	const prefix = "[".repeat(2_000);
	const suffix = `, invalid${"]".repeat(2_000)}`;

	expect(splitJsonSegments(prefix + raw + suffix)).toEqual([
		{ kind: "text", text: prefix },
		{ kind: "json", raw, value: Array(2_001).fill(0) },
		{ kind: "text", text: suffix },
	]);
});
