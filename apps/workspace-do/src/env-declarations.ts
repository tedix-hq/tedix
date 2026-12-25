import { BINDING_DECLARATIONS } from "./binding-declarations";
import { BINDING_NAMES } from "./binding-names";

/** Only advertise methods here. describe_binding serves their full types on demand. */
export const bindingIndex = BINDING_NAMES.map((name) => {
	const methods = Array.from(
		BINDING_DECLARATIONS[name].matchAll(/^  (\w+)\(/gm),
		(match) => match[1],
	);
	return `env.${name}: ${methods.join(", ")}`;
}).join("\n");
