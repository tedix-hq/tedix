/** The long edge kept when a photo is redrawn without its metadata. */
const MAX_EDGE = 4096;
const TITLE_MAX = 120;

/**
 * Redraw a photo as a JPEG. The copy carries the pixels, already turned the
 * right way, and none of the original's metadata, so no location.
 */
export async function withoutLocation(file: Blob): Promise<Blob> {
	const bitmap = await createImageBitmap(file, {
		imageOrientation: "from-image",
	});
	try {
		const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(bitmap.width * scale));
		canvas.height = Math.max(1, Math.round(bitmap.height * scale));
		const context = canvas.getContext("2d");
		if (!context) throw new Error("Could not prepare the photo.");
		// JPEG has no transparency; a screenshot keeps a white background.
		context.fillStyle = "#fff";
		context.fillRect(0, 0, canvas.width, canvas.height);
		context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		return await new Promise<Blob>((resolve, reject) =>
			canvas.toBlob(
				(blob) =>
					blob ? resolve(blob) : reject(new Error("Could not encode photo.")),
				"image/jpeg",
				0.9,
			),
		);
	} finally {
		bitmap.close();
	}
}

type Named = { id: string; name: string };

function mentions(text: string, name: string) {
	const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return (
		!!escaped &&
		new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(
			text,
		)
	);
}

/** The one person the sentence names, by full name or first name. */
function namedPerson(text: string, people: readonly Named[]) {
	for (const name of [
		(person: Named) => person.name,
		(person: Named) => person.name.split(/\s+/)[0]!,
	]) {
		const found = people.filter((person) => mentions(text, name(person)));
		if (found.length === 1) return found[0]!.id;
		if (found.length > 1) return undefined;
	}
	return undefined;
}

/**
 * A title, workspace and owner for one typed or dictated sentence. It reads
 * only names already on the device, so it also works without a connection.
 */
export function proposeCapture(
	sentence: string,
	{
		workspaces,
		people,
		currentWorkspaceId,
		lastWorkspaceId,
	}: {
		workspaces: readonly Named[];
		people: readonly Named[];
		currentWorkspaceId?: string;
		lastWorkspaceId?: string;
	},
) {
	const text = sentence.trim().replace(/\s+/g, " ");
	const first = /^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
	const line = first.replace(/[.!?]+$/, "");
	const title =
		line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
	const known = (id: string | undefined) =>
		workspaces.find((workspace) => workspace.id === id)?.id;
	return {
		title,
		workspaceId:
			// The longest name wins: "Berlin office" over "Berlin".
			workspaces
				.filter((workspace) => mentions(text, workspace.name))
				.sort((a, b) => b.name.length - a.name.length)[0]?.id ??
			known(currentWorkspaceId) ??
			known(lastWorkspaceId) ??
			workspaces[0]?.id,
		ownerId: namedPerson(text, people),
	};
}
