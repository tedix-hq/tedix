import * as z from "zod";
import type { RuntimeRequestHost } from "./runtime-request-host";

async function parseBrowserRequestBody<T>(
	request: Request,
	schema: z.ZodType<T>,
): Promise<{ data: T } | Response> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json(
			{ error: "invalid_json", message: "Request body must be valid JSON." },
			{ status: 400 },
		);
	}
	const input = schema.safeParse(body);
	if (!input.success) {
		return Response.json(
			{ error: "invalid_body", message: z.prettifyError(input.error) },
			{ status: 400 },
		);
	}
	return input;
}

export async function readBrowserTakeoverStatus(
	host: Pick<RuntimeRequestHost, "browserTakeoverStatus" | "state">,
	request: Request,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });
	if (!(await adminAuthorized()))
		return new Response("Forbidden", { status: 403 });
	const input = await parseBrowserRequestBody(
		request,
		z.object({ approvalRequestId: z.uuid() }),
	);
	if (input instanceof Response) return input;
	return Response.json(
		await host.browserTakeoverStatus(
			input.data.approvalRequestId,
			host.state.budgets?.browserBudgetDaily ?? 50,
			"operator",
		),
	);
}

export async function manageBrowserLoginSession(
	host: Pick<RuntimeRequestHost, "browserLoginSession">,
	request: Request,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });
	if (!(await adminAuthorized()))
		return new Response("Forbidden", { status: 403 });
	const input = await parseBrowserRequestBody(
		request,
		z.object({ action: z.enum(["status", "end"]) }),
	);
	if (input instanceof Response) return input;
	return Response.json(await host.browserLoginSession(input.data.action));
}
