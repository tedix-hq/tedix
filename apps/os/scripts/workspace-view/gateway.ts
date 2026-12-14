import * as z from "zod";
import {
	callAgentBrowserGateway,
	type AgentBrowserGateway,
} from "../../src/auth/agent-browser-gateway";
import { McpProxyError } from "../../src/widgets/proxy";

const resultPage = z.object({
	handle: z.uuid(),
	complete: z.boolean(),
	value: z.unknown().optional(),
	text: z.string().optional(),
	nextOffset: z.number().int().positive().optional(),
});

/**
 * Runs one gateway read under the agent's own credential and returns its whole
 * result, following the result handle a large value (an image) comes back as.
 */
export async function readGateway(
	gateway: AgentBrowserGateway,
	authorization: string,
	code: string,
) {
	const call = async (source: string) => {
		for (let tries = 0; ; tries++) {
			try {
				const raw = (await callAgentBrowserGateway(
					gateway,
					authorization,
					source,
				)) as {
					isError?: boolean;
					structuredContent?: { executionId?: string; result?: unknown };
				};
				if (raw.isError || !raw.structuredContent)
					throw new Error(
						`Gateway read refused: ${JSON.stringify(raw).slice(0, 500)}`,
					);
				return raw.structuredContent;
			} catch (error) {
				// A spent session budget answers 429; wait it out like the CLI does.
				// The gateway answers 503 briefly while its tool index refreshes.
				const status = error instanceof McpProxyError ? error.status : 0;
				if (![429, 503].includes(status) || tries >= 4) throw error;
				await new Promise((done) =>
					setTimeout(done, status === 429 ? 30_000 : 5_000),
				);
			}
		}
	};
	const first = await call(code);
	const executionId = z.uuid().parse(first.executionId);
	const handle = z
		.object({ __tedix_result_handle: z.literal(true), handle: z.uuid() })
		.safeParse(first.result);
	if (!handle.success) return { executionId, value: first.result };
	let text = "";
	let offset = 0;
	for (let pages = 0; pages < 200; pages++) {
		const args = JSON.stringify({
			handle: handle.data.handle,
			offset,
			limit: 200_000,
		});
		const page = resultPage.parse(
			(await call(`async () => await discover.read_result(${args})`)).result,
		);
		if (offset === 0 && page.complete && page.value !== undefined)
			return { executionId, value: page.value };
		text += page.text ?? "";
		if (page.complete) return { executionId, value: JSON.parse(text) };
		if (!page.nextOffset || page.nextOffset <= offset) break;
		offset = page.nextOffset;
	}
	throw new Error("The gateway result did not finish within 200 pages.");
}
