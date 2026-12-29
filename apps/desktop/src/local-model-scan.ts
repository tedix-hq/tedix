import {
	listLocalModels,
	localModelProviders,
	type LocalModelProvider,
} from "./local-model-client";
import { localModelAbilities } from "@tedix/api-contract/schemas/local-model";
import { ollamaMemoryNotice } from "./local-model-memory";
import { settings } from "./setup-runtime";

/** One kind of AI model server, and what Tedix found on its port. */
export interface LocalModelFound {
	provider: LocalModelProvider;
	label: string;
	port: number;
	models: number;
	reachable: boolean;
	/** Set when its models can take most of this Mac's memory. */
	memory?: string;
}

const FRESH_MS = 10_000;
let cached: { at: number; found: LocalModelFound[] } | undefined;
let scanning: Promise<LocalModelFound[]> | undefined;

export async function discoverLocalModels() {
	const ports = settings().localModels?.ports;
	return Promise.all(
		(Object.keys(localModelProviders) as LocalModelProvider[]).map(
			async (provider) => {
				const { label, port: usual } = localModelProviders[provider];
				const port = ports?.[provider] ?? usual;
				const models = await listLocalModels({ provider, port }).catch(
					() => undefined,
				);
				// The folder workspace passes its model list as comma-separated IDs.
				const ids =
					models?.filter(
						(id) =>
							id === id.trim() &&
							id.length <= 300 &&
							!/[,\x00-\x1f\x7f]/.test(id),
					) ?? [];
				const memory =
					provider === "ollama" && ids.length
						? await ollamaMemoryNotice(port, ids)
						: undefined;
				return {
					provider,
					label,
					port,
					ids,
					reachable: models !== undefined,
					memory,
				};
			},
		),
	);
}

/** The models of a server that can chat but not call tools, so not do tasks. */
export async function chatOnlyModels({
	port,
	ids,
}: {
	port: number;
	ids: string[];
}): Promise<Set<string>> {
	const chatOnly = await Promise.all(
		ids.map(
			async (id) =>
				!(await localModelAbilities(`http://127.0.0.1:${port}/v1`, id)).tools,
		),
	);
	return new Set(ids.filter((_, index) => chatOnly[index]));
}

/** Looks at the usual local ports. A server that is not running counts zero. */
export function scanLocalModels(force = false): Promise<LocalModelFound[]> {
	if (!force && cached && Date.now() - cached.at < FRESH_MS)
		return Promise.resolve(cached.found);
	scanning ??= (async () => {
		const found = (await discoverLocalModels()).map(({ ids, ...server }) => ({
			...server,
			models: ids.length,
		}));
		cached = { at: Date.now(), found };
		return found;
	})().finally(() => {
		scanning = undefined;
	});
	return scanning;
}
