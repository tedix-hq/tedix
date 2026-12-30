interface ZipFileEntry {
	method: number;
	compressedSize: number;
	size: number;
	offset: number;
}

export class ZipReader {
	readonly #bytes: Uint8Array;
	readonly #view: DataView;
	readonly #entries = new Map<string, ZipFileEntry>();
	readonly #inflatedBytesLimit: number;
	#inflated = 0;

	constructor(bytes: Uint8Array, inflatedBytesLimit: number) {
		this.#bytes = bytes;
		this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.#inflatedBytesLimit = inflatedBytesLimit;
		const end = this.#findEnd();
		let offset = this.#view.getUint32(end + 16, true);
		const count = this.#view.getUint16(end + 10, true);
		for (let index = 0; index < count; index += 1) {
			if (this.#u32(offset) !== 0x02014b50)
				throw new Error("This file is damaged or is not an Office file.");
			const flags = this.#view.getUint16(offset + 8, true);
			const nameLength = this.#view.getUint16(offset + 28, true);
			const extraLength = this.#view.getUint16(offset + 30, true);
			const commentLength = this.#view.getUint16(offset + 32, true);
			const name = new TextDecoder().decode(
				bytes.subarray(offset + 46, offset + 46 + nameLength),
			);
			if (flags & 1)
				throw new Error("This file is password protected and cannot be read.");
			this.#entries.set(name.replace(/^\/+/, ""), {
				method: this.#view.getUint16(offset + 10, true),
				compressedSize: this.#u32(offset + 20),
				size: this.#u32(offset + 24),
				offset: this.#u32(offset + 42),
			});
			offset += 46 + nameLength + extraLength + commentLength;
		}
	}

	#u32(offset: number) {
		if (offset < 0 || offset + 4 > this.#bytes.length)
			throw new Error("This file is damaged or is not an Office file.");
		return this.#view.getUint32(offset, true);
	}

	#findEnd() {
		const stop = Math.max(0, this.#bytes.length - 65_557);
		for (let offset = this.#bytes.length - 22; offset >= stop; offset -= 1) {
			if (this.#view.getUint32(offset, true) === 0x06054b50) return offset;
		}
		throw new Error("This file is damaged or is not an Office file.");
	}

	has(name: string) {
		return this.#entries.has(name);
	}

	names() {
		return this.#entries.keys();
	}

	async text(name: string): Promise<string | null> {
		const bytes = await this.bytes(name);
		return bytes && new TextDecoder().decode(bytes);
	}

	async bytes(name: string, maxBytes = Infinity): Promise<Uint8Array | null> {
		const entry = this.#entries.get(name);
		if (!entry) return null;
		if (entry.size === 0xffffffff || entry.compressedSize === 0xffffffff)
			throw new Error("This file is too large to read.");
		if (entry.size > maxBytes) return null;
		if (this.#u32(entry.offset) !== 0x04034b50)
			throw new Error("This file is damaged or is not an Office file.");
		const start =
			entry.offset +
			30 +
			this.#view.getUint16(entry.offset + 26, true) +
			this.#view.getUint16(entry.offset + 28, true);
		const data = this.#bytes.subarray(start, start + entry.compressedSize);
		const budget = this.#inflatedBytesLimit - this.#inflated;
		let content: Uint8Array;
		if (entry.method === 0) content = data;
		else if (entry.method === 8)
			content = await inflate(data, Math.min(budget, maxBytes));
		else
			throw new Error("This file uses a compression method Tedix cannot read.");
		this.#inflated += content.length;
		if (this.#inflated > this.#inflatedBytesLimit)
			throw new Error("This file is too large to read.");
		return content.length <= maxBytes ? content : null;
	}
}

async function inflate(data: Uint8Array, limit: number): Promise<Uint8Array> {
	const source = new Response(data as BodyInit).body;
	if (!source) throw new Error("This file could not be read.");
	const reader = source
		.pipeThrough(new DecompressionStream("deflate-raw"))
		.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.length;
		if (total > limit) {
			await reader.cancel();
			throw new Error("This file is too large to read.");
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}
