// @vitest-environment node
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ModelContextLike } from "@tedix/webmcp-core/model-context";
import {
	registerWebMcpScope,
	setModelContextResolverForTests,
	webMcpRegisteredToolNames,
} from "@tedix/webmcp-core/registry";

import { buildChatWebMcpTools } from "@/components/chat-webmcp-tools";

function buildTools() {
	return buildChatWebMcpTools(() => {
		throw new Error("Registration must not resolve Chat WebMCP dependencies");
	});
}

function tool(name: string) {
	const def = buildTools().find((t) => t.name === name);
	if (!def) throw new Error(`missing tool ${name}`);
	return def;
}

afterEach(() => {
	setModelContextResolverForTests(null);
});

describe("buildChatWebMcpTools", () => {
	it("marks chat mutations as writes and chat inventories as untrusted reads", () => {
		expect(tool("send_chat_message").annotations).toEqual({
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		});
		expect(tool("list_conversations").annotations).toEqual({
			readOnlyHint: true,
			untrustedContentHint: true,
		});
	});

	it("marks approval decisions and delegation consequential", () => {
		for (const name of ["respond_home_approval", "delegate_task_to_tedi"])
			expect(tool(name).annotations).toEqual({
				readOnlyHint: false,
				consequentialHint: true,
			});
	});

	it("registers the six chat tools under the chat scope", () => {
		const context: ModelContextLike = { registerTool: () => {} };
		setModelContextResolverForTests(() => context);
		const dispose = registerWebMcpScope("chat", buildTools());
		expect(webMcpRegisteredToolNames()).toEqual([
			"respond_home_approval",
			"send_chat_message",
			"delegate_task_to_tedi",
			"get_chat_run_status",
			"list_tedis",
			"list_conversations",
		]);
		dispose();
	});
});
