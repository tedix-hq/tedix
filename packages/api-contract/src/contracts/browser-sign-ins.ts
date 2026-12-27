import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import { BrowserSignInSchema } from "../schemas/browser-sign-ins";

// Only the person who signed in reviews or ends a kept sign-in, so no agent
// reaches these. Keeping one happens in the cloud browser itself.
export const browserSignInsContract = oc
	.route({ tags: ["browser-sign-ins"], prefix: "/browser-sign-ins" })
	.errors(baseErrors)
	.router({
		list: oc
			.route({
				description: "List the site sign-ins you kept in the cloud browser.",
				mcp: { hidden: true },
			})
			.output(z.array(BrowserSignInSchema)),
		stopTedi: oc
			.route({
				description: "Stop one tedi using a site sign-in you kept.",
				method: "POST",
				mcp: { hidden: true },
			})
			.input(z.object({ id: z.uuid(), tediId: z.string().min(1) }).strict())
			.output(z.object({ id: z.uuid() })),
		remove: oc
			.route({
				description: "Remove a site sign-in you kept and its stored cookies.",
				method: "POST",
				mcp: { hidden: true },
			})
			.input(z.object({ id: z.uuid() }).strict())
			.output(z.object({ id: z.uuid() })),
	});
