import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { projectWorkbook } from "@tedix/api-contract/utils/workbook-literals";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import { outputPayloadTooLarge } from "./app-runtime-output-size";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";

export function evaluateSheet(
	deps: AppRuntimeHostDeps,
	args: unknown,
): AppRuntimeHostResult {
	const { context } = deps;
	if (context.role === "viewer") return { ok: false, error: "not_permitted" };
	if (!isRecord(args)) return { ok: false, error: "bad_arguments" };
	if (outputPayloadTooLarge(args.content))
		return { ok: false, error: "too_large" };
	const parsed = OsOutputContentInputSchema.safeParse(args.content);
	if (!parsed.success) return { ok: false, error: "bad_arguments" };
	const content = canonicalizeOutputContent(parsed.data);
	if (content.kind !== "sheet") return { ok: false, error: "bad_arguments" };
	return {
		ok: true,
		value: projectWorkbook(evaluateWorkbook(content.workbook)),
	};
}
