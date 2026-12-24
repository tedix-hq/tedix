import { CallNotApplied } from "./call-failure";
import { MAX_VIEWS_PER_TURN } from "./views";
import { MAX_TOOL_IMAGES_PER_TURN } from "./tool-images";
import type { BindingDeps } from "./bindings";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";

/** Takes up to `wanted` of the turn's picture slots and says how many it got. */
export function imageRoom(
	host: Pick<WorkspaceBindingHost, "toolImagesShown">,
	turnId: string,
	wanted: number,
) {
	const shown = host.toolImagesShown.get(turnId) ?? 0;
	const room = Math.min(wanted, Math.max(0, MAX_TOOL_IMAGES_PER_TURN - shown));
	host.toolImagesShown.set(turnId, shown + room);
	return room;
}

export function workspaceAppBindingDeps(
	host: WorkspaceBindingHost,
	context: WorkspaceBindingContext,
): Pick<BindingDeps, "showView" | "showToolImages" | "viewAppSlug"> {
	const { scope, turn } = context;
	return {
		showView: (view) => {
			const shown = host.viewsShown.get(turn.turnId) ?? 0;
			if (shown >= MAX_VIEWS_PER_TURN)
				throw new CallNotApplied(
					`At most ${MAX_VIEWS_PER_TURN} views per answer`,
				);
			host.viewsShown.set(turn.turnId, shown + 1);
			host.events.append(turn.conversationId, {
				type: "view.shown",
				turnId: turn.turnId,
				...view,
			});
		},
		showToolImages: (images) => {
			const room = imageRoom(host, turn.turnId, images.length);
			for (const image of images.slice(0, room))
				host.events.append(turn.conversationId, {
					type: "image.shown",
					turnId: turn.turnId,
					imageId: crypto.randomUUID(),
					...image,
				});
		},
		viewAppSlug: () => host.viewAppSlug(scope.organizationId),
	};
}
