import { Link } from "@tanstack/react-router";
import { jsx } from "react/jsx-runtime";
import * as z from "zod";
import { jsonTextSchema } from "@/components/kumo/forms/json-text-schema";
import { PageBack } from "@/components/kumo/page";

export function parseRunParams(value: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(value);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Run parameters must be a JSON object.");
	}
	return parsed as Record<string, unknown>;
}

export const skillRunSchema = z.object({
	tediId: z.string().min(1, "Select a tedi."),
	paramsText: jsonTextSchema(parseRunParams),
});

export const skillBack = jsx(PageBack, {
	render: jsx(Link, { to: "/skills" }),
	children: "All skills",
});
