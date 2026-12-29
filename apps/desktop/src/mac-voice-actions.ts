const keys = [
	..."abcdefghijklmnopqrstuvwxyz0123456789",
	"return",
	"escape",
	"tab",
	"space",
	"delete",
	"left",
	"right",
	"up",
	"down",
] as const;
const modifiers = ["command", "option", "control", "shift"] as const;

export type MacVoiceAction =
	| { name: "open_app"; bundle: string }
	| { name: "click"; x: number; y: number; button: "left" | "right" | "double" }
	| { name: "scroll"; x: number; y: number; lines: number }
	| { name: "type_text"; text: string }
	| { name: "press_key"; key: string; modifiers: string[] };

const position = {
	x: {
		type: "integer",
		description:
			"Horizontal position in the display image, normalized from 0 to 999.",
	},
	y: {
		type: "integer",
		description:
			"Vertical position in the display image, normalized from 0 to 999.",
	},
};

function tool(
	name: MacVoiceAction["name"],
	description: string,
	properties: object,
) {
	return {
		type: "function",
		name,
		description,
		parameters: {
			type: "object",
			properties,
			required: Object.keys(properties),
			additionalProperties: false,
		},
	};
}

export const macVoiceTools = [
	tool(
		"open_app",
		"Open an installed Mac app by bundle ID. Ask if you don't know the ID.",
		{
			bundle: { type: "string" },
		},
	),
	tool("click", "Click a point on the current display image.", {
		...position,
		button: { type: "string", enum: ["left", "right", "double"] },
	}),
	tool(
		"scroll",
		"Scroll at a point on the current display. Positive lines scroll up; negative lines scroll down.",
		{
			...position,
			lines: { type: "integer" },
		},
	),
	tool(
		"type_text",
		"Type up to 120 characters of literal, single-line text in the focused app.",
		{
			text: { type: "string" },
		},
	),
	tool("press_key", "Press a key or shortcut in the focused app.", {
		key: { type: "string", enum: keys },
		modifiers: { type: "array", items: { type: "string", enum: modifiers } },
	}),
];

function integerIn(value: unknown, min: number, max: number): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= min &&
		value <= max
	);
}

export function parseMacVoiceAction(
	name: unknown,
	argumentsJson: unknown,
): MacVoiceAction | undefined {
	if (typeof argumentsJson !== "string" || argumentsJson.length > 2048) return;
	let args: Record<string, unknown>;
	try {
		args = JSON.parse(argumentsJson);
	} catch {
		return;
	}
	if (!args || typeof args !== "object" || Array.isArray(args)) return;
	const { x, y, button, lines, bundle, text, key, modifiers: flags } = args;
	if (
		name === "open_app" &&
		typeof bundle === "string" &&
		/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(bundle) &&
		bundle.length <= 150
	)
		return { name, bundle };
	if (
		name === "type_text" &&
		typeof text === "string" &&
		text.length > 0 &&
		text.length <= 120 &&
		!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(text)
	)
		return { name, text };
	if (
		name === "press_key" &&
		keys.some((allowed) => allowed === key) &&
		Array.isArray(flags) &&
		flags.length <= modifiers.length &&
		flags.every((flag) => modifiers.includes(flag)) &&
		new Set(flags).size === flags.length
	)
		return { name, key: key as string, modifiers: flags };
	if (!integerIn(x, 0, 999) || !integerIn(y, 0, 999)) return;
	if (
		name === "click" &&
		(button === "left" || button === "right" || button === "double")
	)
		return { name, x, y, button };
	if (name === "scroll" && integerIn(lines, -10, 10) && lines !== 0)
		return { name, x, y, lines };
}

export function describeMacVoiceAction(
	action: MacVoiceAction,
	appName: string,
) {
	switch (action.name) {
		case "open_app":
			return `Open ${action.bundle}`;
		case "click":
			return `${action.button} click at (${action.x}, ${action.y})`;
		case "scroll":
			return `Scroll ${Math.abs(action.lines)} lines ${action.lines > 0 ? "up" : "down"} at (${action.x}, ${action.y})`;
		case "type_text":
			return `Type ${JSON.stringify(action.text)} in ${appName}`;
		case "press_key":
			return `Press ${[...action.modifiers, action.key].join(" + ")} in ${appName}`;
	}
}
