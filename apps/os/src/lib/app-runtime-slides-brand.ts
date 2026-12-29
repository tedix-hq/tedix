import { OsPresentationBrandSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { boundOutputId } from "./app-runtime-slots";

export async function workspaceSlidesBrand(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	if (!isRecord(args) || typeof args.slot !== "string")
		return { ok: false, error: "bad_arguments" };
	const { context } = deps;
	if (
		!deps.workspaceBrand ||
		!context.capabilities?.includes("slides.workspaceBrand") ||
		!appRuntimePermission({
			...context,
			operation: "outputs.write",
			slot: args.slot,
		}).allowed
	)
		return { ok: false, error: "not_permitted" };
	const bound = await boundOutputId(deps, args.slot);
	if (!bound || (await deps.readOutput(bound)).kind !== "presentation")
		return { ok: false, error: "slot_unbound" };
	if (args.action === "list")
		return {
			ok: true,
			value: (await deps.workspaceBrand.list()).filter(
				({ id }) => id !== bound,
			),
		};
	if (args.action === "load" && typeof args.id === "string") {
		const content = await deps.readOutput(args.id);
		if (content.kind !== "presentation" || !content.deck)
			return { ok: false, error: "bad_arguments" };
		const { theme, logo, layouts } = content.deck;
		const source =
			logo && outputAssetDigest(logo.src)
				? await deps.readOutputImage?.({
						workspaceId: context.workspaceId,
						outputId: args.id,
						slot: args.slot,
						url: logo.src,
					})
				: logo?.src;
		if (logo && !source) return { ok: false, error: "host_unavailable" };
		return {
			ok: true,
			value: { theme, logo: logo && { ...logo, src: source! }, layouts },
		};
	}
	if (
		args.action === "save" &&
		typeof args.title === "string" &&
		args.title.trim()
	) {
		const parsed = OsPresentationBrandSchema.safeParse(args.brand);
		if (!parsed.success) return { ok: false, error: "bad_arguments" };
		const brand = parsed.data;
		if (brand.logo && outputAssetDigest(brand.logo.src)) {
			const source = await deps.readOutputImage?.({
				workspaceId: context.workspaceId,
				outputId: bound,
				slot: args.slot,
				url: brand.logo.src,
			});
			if (!source) return { ok: false, error: "host_unavailable" };
			brand.logo.src = source;
		}
		const value = await deps.workspaceBrand.save(
			args.title.trim().slice(0, 120),
			{
				...brand,
				width: 1200,
				height: 675,
				activeSlideId: `slide-${crypto.randomUUID()}`,
				slides: [],
			},
		);
		deps.onWrite?.();
		return { ok: true, value };
	}
	return { ok: false, error: "bad_arguments" };
}
