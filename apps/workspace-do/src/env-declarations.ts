import { BINDING_DECLARATIONS, SHARED_TYPES } from "./binding-declarations";
import { BINDING_NAMES } from "./binding-names";

/** Render the sandbox's TypeScript declarations for the cached system prompt. */
export function renderEnvDeclarations(): string {
	return [
		SHARED_TYPES,
		...BINDING_NAMES.map((name) => BINDING_DECLARATIONS[name]),
		`interface Env { documents: Documents; sheets: Sheets; presentations: Presentations; outputs: Outputs; apps: Apps; resources: Resources; accounts: Accounts; work: Work; views: Views; web: Web; machine: Machine; memory: Memory; usage: Usage; person: Person; tedi: Tedi; chat: Chat; }`,
	].join("\n\n");
}
