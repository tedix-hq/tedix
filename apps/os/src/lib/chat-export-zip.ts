const NO_CONVERSATIONS =
	"This .zip has no conversations file. Choose the .zip you received from ChatGPT or Claude.";
const UNREADABLE = "This .zip could not be read. Download the export again.";

/** Whether a file starts the way a .zip does. */
export async function isZip(file: Blob) {
	const start = new DataView(await file.slice(0, 4).arrayBuffer());
	return start.byteLength === 4 && start.getUint32(0, true) === 0x04034b50;
}

type Entry = {
	name: string;
	method: number;
	packed: number;
	offset: number;
};

/** The file list at the end of a .zip, including the form for large archives. */
async function entries(file: Blob): Promise<Entry[]> {
	const tailStart = Math.max(0, file.size - 66_000);
	const tail = new DataView(await file.slice(tailStart).arrayBuffer());
	let end = tail.byteLength - 22;
	while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
	if (end < 0) throw new Error(UNREADABLE);
	let size = tail.getUint32(end + 12, true);
	let start = tail.getUint32(end + 16, true);
	if (
		start === 0xffffffff &&
		end >= 20 &&
		tail.getUint32(end - 20, true) === 0x07064b50
	) {
		const at = Number(tail.getBigUint64(end - 12, true));
		const large = new DataView(await file.slice(at, at + 56).arrayBuffer());
		if (large.byteLength < 56 || large.getUint32(0, true) !== 0x06064b50)
			throw new Error(UNREADABLE);
		size = Number(large.getBigUint64(40, true));
		start = Number(large.getBigUint64(48, true));
	}
	const list = new DataView(
		await file.slice(start, start + size).arrayBuffer(),
	);
	const found: Entry[] = [];
	for (let at = 0; at + 46 <= list.byteLength;) {
		if (list.getUint32(at, true) !== 0x02014b50) throw new Error(UNREADABLE);
		const nameLength = list.getUint16(at + 28, true);
		const extraLength = list.getUint16(at + 30, true);
		let packed = list.getUint32(at + 20, true);
		const unpacked = list.getUint32(at + 24, true);
		let offset = list.getUint32(at + 42, true);
		// Sizes too large for the usual fields follow in an extra field, in order.
		const extraEnd = at + 46 + nameLength + extraLength;
		for (let extra = at + 46 + nameLength; extra + 4 <= extraEnd;) {
			const length = list.getUint16(extra + 2, true);
			if (list.getUint16(extra, true) === 1) {
				let value = extra + 4;
				if (unpacked === 0xffffffff) value += 8;
				if (packed === 0xffffffff) {
					packed = Number(list.getBigUint64(value, true));
					value += 8;
				}
				if (offset === 0xffffffff)
					offset = Number(list.getBigUint64(value, true));
			}
			extra += 4 + length;
		}
		found.push({
			name: new TextDecoder().decode(
				new Uint8Array(list.buffer, at + 46, nameLength),
			),
			method: list.getUint16(at + 10, true),
			packed,
			offset,
		});
		at = extraEnd + list.getUint16(at + 32, true);
	}
	return found;
}

/**
 * The conversations files inside a ChatGPT or Claude export .zip, unpacked on
 * this device. Nothing else in the archive is read.
 */
export async function zipConversations(file: Blob): Promise<Blob[]> {
	const wanted = (await entries(file))
		.filter(({ name }) =>
			/^conversations[^/]*\.json$/i.test(name.split("/").at(-1) ?? ""),
		)
		.filter(({ name }) => !name.startsWith("__MACOSX/"))
		.sort((a, b) => a.name.localeCompare(b.name));
	if (!wanted.length) throw new Error(NO_CONVERSATIONS);
	const unpacked: Blob[] = [];
	for (const { method, packed, offset } of wanted) {
		const head = new DataView(
			await file.slice(offset, offset + 30).arrayBuffer(),
		);
		if (head.byteLength < 30 || head.getUint32(0, true) !== 0x04034b50)
			throw new Error(UNREADABLE);
		const data =
			offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
		const bytes = file.slice(data, data + packed);
		if (method === 0) unpacked.push(bytes);
		else if (method === 8)
			unpacked.push(
				await new Response(
					bytes.stream().pipeThrough(new DecompressionStream("deflate-raw")),
				)
					.blob()
					.catch(() => {
						throw new Error(UNREADABLE);
					}),
			);
		else throw new Error(UNREADABLE);
	}
	return unpacked;
}
