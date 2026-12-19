import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { EntityAvatar } from "@/shared/entity-avatar";

export function TediAvatar({
	tedi,
	className = "size-9",
}: {
	tedi: Pick<TediType, "id" | "avatar" | "displayName" | "name" | "slug">;
	className?: string;
}) {
	return (
		<EntityAvatar
			id={tedi.id}
			name={tedi.displayName || tedi.name || tedi.slug}
			image={tedi.avatar}
			kind="tedi"
			className={className}
		/>
	);
}
