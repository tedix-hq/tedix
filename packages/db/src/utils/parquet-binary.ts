export class ByteWriter {
	private buf: Uint8Array<ArrayBuffer>;
	private pos = 0;

	constructor(initialCapacity = 1024) {
		this.buf = new Uint8Array(new ArrayBuffer(initialCapacity));
	}

	get length(): number {
		return this.pos;
	}

	private ensure(extra: number): void {
		const needed = this.pos + extra;
		if (needed <= this.buf.byteLength) return;
		let next = this.buf.byteLength * 2;
		while (next < needed) next *= 2;
		const grown = new Uint8Array(new ArrayBuffer(next));
		grown.set(this.buf.subarray(0, this.pos));
		this.buf = grown;
	}

	writeByte(b: number): void {
		this.ensure(1);
		this.buf[this.pos++] = b & 0xff;
	}

	writeBytes(bytes: Uint8Array): void {
		this.ensure(bytes.byteLength);
		this.buf.set(bytes, this.pos);
		this.pos += bytes.byteLength;
	}

	writeUint32LE(value: number): void {
		this.ensure(4);
		const view = new DataView(this.buf.buffer, this.pos, 4);
		view.setUint32(0, value >>> 0, true);
		this.pos += 4;
	}

	writeInt64LE(value: bigint): void {
		this.ensure(8);
		const view = new DataView(this.buf.buffer, this.pos, 8);
		view.setBigInt64(0, value, true);
		this.pos += 8;
	}

	writeFloat64LE(value: number): void {
		this.ensure(8);
		const view = new DataView(this.buf.buffer, this.pos, 8);
		view.setFloat64(0, value, true);
		this.pos += 8;
	}

	writeVarint(value: number): void {
		let v = value >>> 0;
		while (v >= 0x80) {
			this.writeByte((v & 0x7f) | 0x80);
			v >>>= 7;
		}
		this.writeByte(v);
	}

	writeVarintBigInt(value: bigint): void {
		let v = value;
		while (v >= 0x80n) {
			this.writeByte(Number((v & 0x7fn) | 0x80n));
			v >>= 7n;
		}
		this.writeByte(Number(v));
	}

	writeZigZag32(value: number): void {
		const zz = ((value << 1) ^ (value >> 31)) >>> 0;
		this.writeVarint(zz);
	}

	writeZigZag64(value: bigint): void {
		const zz = (value << 1n) ^ (value >> 63n);
		this.writeVarintBigInt(BigInt.asUintN(64, zz));
	}

	toUint8Array(): Uint8Array<ArrayBuffer> {
		const out = new Uint8Array(new ArrayBuffer(this.pos));
		out.set(this.buf.subarray(0, this.pos));
		return out;
	}
}

export class ByteReader {
	private pos = 0;

	constructor(private readonly buf: Uint8Array) {}

	get offset(): number {
		return this.pos;
	}

	set offset(value: number) {
		if (value < 0 || value > this.buf.byteLength)
			throw new Error("Parquet read offset out of bounds");
		this.pos = value;
	}

	readByte(): number {
		if (this.pos >= this.buf.byteLength)
			throw new Error("Unexpected end of Parquet data");
		return this.buf[this.pos++]!;
	}

	readBytes(length: number): Uint8Array {
		if (length < 0 || this.pos + length > this.buf.byteLength)
			throw new Error("Unexpected end of Parquet data");
		const slice = this.buf.subarray(this.pos, this.pos + length);
		this.pos += length;
		return slice;
	}

	readUint32LE(): number {
		const bytes = this.readBytes(4);
		return new DataView(
			bytes.buffer,
			bytes.byteOffset,
			bytes.byteLength,
		).getUint32(0, true);
	}

	readInt64LE(): bigint {
		const bytes = this.readBytes(8);
		return new DataView(
			bytes.buffer,
			bytes.byteOffset,
			bytes.byteLength,
		).getBigInt64(0, true);
	}

	readFloat64LE(): number {
		const bytes = this.readBytes(8);
		return new DataView(
			bytes.buffer,
			bytes.byteOffset,
			bytes.byteLength,
		).getFloat64(0, true);
	}

	readVarint(): number {
		let result = 0;
		let shift = 0;
		while (true) {
			const b = this.readByte();
			result |= (b & 0x7f) << shift;
			if ((b & 0x80) === 0) return result >>> 0;
			shift += 7;
			if (shift > 35) throw new Error("Parquet varint overflow");
		}
	}

	readVarintBigInt(): bigint {
		let result = 0n;
		let shift = 0n;
		while (true) {
			const b = this.readByte();
			result |= BigInt(b & 0x7f) << shift;
			if ((b & 0x80) === 0) return result;
			shift += 7n;
			if (shift > 70n) throw new Error("Parquet varint64 overflow");
		}
	}

	readZigZag32(): number {
		const n = this.readVarint();
		return (n >>> 1) ^ -(n & 1);
	}

	readZigZag64(): bigint {
		const n = this.readVarintBigInt();
		return (n >> 1n) ^ -(n & 1n);
	}
}
