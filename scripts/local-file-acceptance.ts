import { createLink, createORPCClient } from "@tedix/api-client/client";
import type { ApiContract } from "@tedix/api-contract/contracts/api";
import type { RouterContractClient } from "@tedix/api-contract/types";

export async function verifyLocalFiles(
	osOrigin: string,
	workspaceId: string,
	outputId: string,
) {
	const client: RouterContractClient<ApiContract> = createORPCClient(
		createLink({
			url: `${osOrigin}/api/rpc`,
			fetch: async (request, init) => {
				const response = await fetch(request, init);
				console.log(
					`HTTP ${response.status} ${new URL(request instanceof Request ? request.url : String(request)).pathname}`,
				);
				if (response.status !== 200)
					throw new Error(
						`Local file acceptance requires HTTP 200: ${await response.text()}`,
					);
				return response;
			},
		}),
	);
	const { gadget } = await client.osWorkspaces.gadgets.installOutputEditor({
		workspaceId,
		outputId,
		kind: "sheet",
	});
	const scope = { workspaceId, gadgetId: gadget.id };
	const { session } = await client.osAppRuntime.open(scope);
	const content = await client.osAppRuntime.readOutput({
		...scope,
		session,
		slot: "opportunities",
	});
	if (
		content.kind !== "sheet" ||
		!content.columns.includes("Source (link)") ||
		content.rows.length === 0
	)
		throw new Error("The opened editor could not read the Opportunities sheet");
	await client.osWorkspaces.outputs.create({
		workspaceId,
		kind: "sheet",
		title: "Local acceptance sheet",
	});
}
