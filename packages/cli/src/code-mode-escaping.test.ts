import { expect, it, spyOn } from "bun:test";
import { callHomeTool } from "./home-client-code-reads";
import { runSkillCommand, type SkillContext } from "./skill";

const hostile =
	'"; throw new Error("escaped"); // ` ${escape()} </script>\u2028\u2029 end';
function execute(source: string, namespace: string, tools: object) {
	expect(source).not.toContain("</script>");
	expect(source).not.toMatch(/[\u2028\u2029]/);
	return new Function(namespace, `return (${source})()`)(tools);
}

it("keeps Home tool arguments as data", async () => {
	const args = { text: hostile };
	const result = await callHomeTool.call(
		{
			callTool: async (name, input) => {
				expect(name).toBe("code");
				return execute(input.code as string, "home", {
					read_home_run: (value: unknown) => value,
				});
			},
		},
		"read_home_run",
		args,
	);
	expect(result).toEqual(args);
});

it("rejects a hostile skill identifier before generating a program", async () => {
	let calls = 0;
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	const ctx = {
		client: {
			runCode: async () => {
				calls++;
			},
		},
		flow: {},
		color: { enabled: false },
	} as unknown as SkillContext;
	try {
		expect(await runSkillCommand(`show ${hostile}`, ctx)).toBe(2);
		expect(calls).toBe(0);
	} finally {
		stderr.mockRestore();
	}
});
