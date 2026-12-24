import type {
	Api,
	AssistantMessageEvent,
	Context,
	Model,
} from "@earendil-works/pi-ai";
// The package root loses this module's initializer in the bundled Worker.
import { createModels } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ModelPort } from "./model";

export const workspacePiModel = { provider: "workspace", id: "admitted" };

export function workspacePiModels(
	port: ModelPort,
	stream: (
		context: Context,
		options?: { signal?: AbortSignal; maxTokens?: number },
	) => Promise<AssistantMessageEventStream>,
	observe: (event: AssistantMessageEvent) => Promise<void>,
) {
	const model: Model<Api> = {
		...workspacePiModel,
		name: port.id,
		api: "workspace-admitted",
		baseUrl: "",
		input: port.supportsImages ? ["text", "image"] : ["text"],
		reasoning: false,
		contextWindow: port.contextWindow,
		maxTokens: port.maxOutputTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const dispatch = (
		_model: Model<Api>,
		context: Pick<Context, "messages">,
		options?: { signal?: AbortSignal; maxTokens?: number },
	) => {
		const events = new AssistantMessageEventStream();
		void (async () => {
			try {
				const source = await stream(context, options);
				for await (const event of source) {
					await observe(event);
					if (event.type === "error") {
						const refusal = port.admissionRefusal?.();
						if (refusal) event.error.errorMessage = refusal;
					}
					events.push(event);
				}
				events.end(await source.result());
			} catch (error) {
				events.push({
					type: "error",
					reason: "error",
					error: {
						role: "assistant",
						content: [],
						api: model.api,
						provider: model.provider,
						model: port.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { ...model.cost, total: 0 },
						},
						stopReason: "error",
						errorMessage:
							error instanceof Error ? error.message : String(error),
						timestamp: Date.now(),
					},
				});
			} finally {
				events.end();
			}
		})();
		return events;
	};
	const models = createModels();
	models.setProvider({
		id: model.provider,
		name: "Workspace admitted model",
		getModels: () => [model],
		auth: {
			apiKey: {
				name: "Workspace inference admission",
				resolve: async () => ({ auth: {}, source: "workspace" }),
			},
		},
		stream: dispatch,
		streamSimple: dispatch,
	});
	return models;
}
