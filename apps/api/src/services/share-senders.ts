import { osShareTitleSlug } from "@tedix/api-contract/utils/share-slug";
import type { listSharesReceived } from "@tedix/db/queries/shares-received";
import type { BaseContext } from "../rpc/context";
import { authorNames } from "./author-names";

type Received = Awaited<ReturnType<typeof listSharesReceived>>[number];

/** Who shared each file or app with the reader, by their id. */
export function shareSenderNames(
	context: Pick<BaseContext, "db">,
	organizationId: string,
	rows: readonly Pick<Received, "sharedByKind" | "sharedById">[],
) {
	return authorNames(
		context,
		organizationId,
		rows.map(({ sharedByKind, sharedById }) => ({
			authorType: sharedByKind === "service" ? "system" : sharedByKind,
			authorId: sharedById,
		})),
	);
}

/** A share link's address on the organization's own Tedix OS. */
export function shareLinkPath(publicId: string, title: string): string {
	const slug = osShareTitleSlug(title);
	return `/s/${publicId}${slug ? `/${slug}` : ""}`;
}
