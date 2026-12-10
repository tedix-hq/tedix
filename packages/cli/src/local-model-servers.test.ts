import { describe, expect, it } from "bun:test";
import {
	configuredLocalServers,
	discoverLocalModelServers,
} from "./local-model-servers";

const reply = (body: unknown) => new Response(JSON.stringify(body));

describe("local model servers", () => {
	it("reports running servers with their chat models and skips the rest", async () => {
		const found = await discoverLocalModelServers({}, (async (url: string) => {
			if (url.includes("11434"))
				return reply({ models: [{ name: "qwen3:8b", model: "qwen3:8b" }] });
			if (url.includes("1234"))
				return reply({
					data: [{ id: "smollm2-360m-instruct" }, { id: "nomic-embed-text" }],
				});
			throw new Error("refused");
		}) as typeof fetch);
		expect(
			found.map((p) => [p.id, p.kind, p.models?.map((m) => m.id)]),
		).toEqual([
			["opencode/ollama", "local", ["qwen3:8b"]],
			["opencode/lmstudio", "local", ["smollm2-360m-instruct"]],
		]);
	});

	it("reports a loaded model's context", async () => {
		const found = await discoverLocalModelServers({}, (async (url: string) => {
			if (url.includes("1234/api/v1/models"))
				return reply({
					models: [
						{
							key: "qwen3",
							loaded_instances: [
								{ id: "qwen3", config: { context_length: 8192 } },
							],
						},
					],
				});
			if (url.includes("1234"))
				return reply({ data: [{ id: "qwen3" }, { id: "idle" }] });
			throw new Error("refused");
		}) as typeof fetch);
		expect(found[0]!.models).toEqual([
			{ id: "qwen3", contextLength: 8192 },
			{ id: "idle" },
		]);
	});

	it("probes configured servers only on this machine", () => {
		const servers = configuredLocalServers({
			TEDIX_LOCAL_MODEL_SERVERS:
				"mlx=http://127.0.0.1:8080/v1,remote=http://10.0.0.5:8080/v1",
		});
		expect(servers.map((s) => s.id)).toEqual(["ollama", "lmstudio", "mlx"]);
		expect(servers[2]!.url).toBe("http://127.0.0.1:8080/v1/models");
	});
});
