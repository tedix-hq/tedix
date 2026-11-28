/**
 * Minimal spec-compliant Apache Parquet (v1, UNCOMPRESSED, PLAIN) encoder and
 * decoder for flat retention archive tables.
 *
 * Zero external dependencies so Cloudflare Workers, Node, and Vitest share the
 * exact same binary Parquet codec with no WASM cold-start cost.
 *
 * Produces standard `PAR1` files with Thrift Compact Protocol `FileMetaData`,
 * `RowGroup`, `ColumnChunk`, `PageHeader`/`DataPageHeader`, RLE definition
 * levels for nullable columns, and PLAIN column values.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";

const PARQUET_MAGIC = new Uint8Array([0x50, 0x41, 0x52, 0x31]); // "PAR1"
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type ParquetColumnType = "string" | "int64" | "double" | "boolean";

export interface ParquetColumnSpec {
	name: string;
	type: ParquetColumnType;
}

export interface ParquetDecodedFile {
	columns: ParquetColumnSpec[];
	rows: Record<string, JsonValue>[];
	metadata: Record<string, string>;
}

// Parquet Thrift enum values
const PARQUET_TYPE = {
	BOOLEAN: 0,
	INT64: 2,
	DOUBLE: 5,
	BYTE_ARRAY: 6,
} as const;

const CONVERTED_TYPE_UTF8 = 0;
const REPETITION_OPTIONAL = 1;
const ENCODING_PLAIN = 0;
const ENCODING_RLE = 3;
const CODEC_UNCOMPRESSED = 0;
const PAGE_TYPE_DATA = 0;

// Thrift Compact Protocol types
const CT_TRUE = 1;
const CT_FALSE = 2;
const CT_I32 = 5;
const CT_I64 = 6;
const CT_BINARY = 8;
const CT_LIST = 9;
const CT_STRUCT = 12;

class ByteWriter {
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

class ByteReader {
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

class CompactWriter {
	private fieldStack: number[] = [];

	constructor(private readonly out: ByteWriter) {}

	beginStruct(): void {
		this.fieldStack.push(0);
	}

	endStruct(): void {
		this.out.writeByte(0);
		this.fieldStack.pop();
	}

	private writeFieldHeader(fieldId: number, type: number): void {
		const last = this.fieldStack[this.fieldStack.length - 1] ?? 0;
		const delta = fieldId - last;
		if (delta > 0 && delta <= 15) {
			this.out.writeByte((delta << 4) | type);
		} else {
			this.out.writeByte(type);
			this.out.writeZigZag32(fieldId);
		}
		this.fieldStack[this.fieldStack.length - 1] = fieldId;
	}

	writeI32Field(fieldId: number, value: number): void {
		this.writeFieldHeader(fieldId, CT_I32);
		this.out.writeZigZag32(value);
	}

	writeI64Field(fieldId: number, value: bigint): void {
		this.writeFieldHeader(fieldId, CT_I64);
		this.out.writeZigZag64(value);
	}

	writeStringField(fieldId: number, value: string): void {
		this.writeFieldHeader(fieldId, CT_BINARY);
		const bytes = encoder.encode(value);
		this.out.writeVarint(bytes.byteLength);
		this.out.writeBytes(bytes);
	}

	writeListHeader(fieldId: number, elemType: number, size: number): void {
		this.writeFieldHeader(fieldId, CT_LIST);
		if (size < 15) {
			this.out.writeByte((size << 4) | elemType);
		} else {
			this.out.writeByte(0xf0 | elemType);
			this.out.writeVarint(size);
		}
	}

	writeStructField(fieldId: number, write: () => void): void {
		this.writeFieldHeader(fieldId, CT_STRUCT);
		this.beginStruct();
		write();
		this.endStruct();
	}

	writeI32(value: number): void {
		this.out.writeZigZag32(value);
	}

	writeString(value: string): void {
		const bytes = encoder.encode(value);
		this.out.writeVarint(bytes.byteLength);
		this.out.writeBytes(bytes);
	}
}

class CompactReader {
	constructor(private readonly input: ByteReader) {}

	readStruct(onField: (fieldId: number, type: number) => void): void {
		let lastFieldId = 0;
		while (true) {
			const header = this.input.readByte();
			if (header === 0) return;
			const type = header & 0x0f;
			const delta = header >>> 4;
			const fieldId =
				delta === 0 ? this.input.readZigZag32() : lastFieldId + delta;
			lastFieldId = fieldId;
			onField(fieldId, type);
		}
	}

	readI32(): number {
		return this.input.readZigZag32();
	}

	readI64(): bigint {
		return this.input.readZigZag64();
	}

	readString(): string {
		const len = this.input.readVarint();
		return decoder.decode(this.input.readBytes(len));
	}

	readListHeader(): { elemType: number; size: number } {
		const b = this.input.readByte();
		const elemType = b & 0x0f;
		const shortSize = b >>> 4;
		const size = shortSize === 15 ? this.input.readVarint() : shortSize;
		return { elemType, size };
	}

	skip(type: number): void {
		switch (type) {
			case CT_TRUE:
			case CT_FALSE:
				return;
			case 3: // BYTE
				this.input.readByte();
				return;
			case 4: // I16
			case CT_I32:
				this.input.readZigZag32();
				return;
			case CT_I64:
				this.input.readZigZag64();
				return;
			case 7: // DOUBLE
				this.input.readBytes(8);
				return;
			case CT_BINARY: {
				const len = this.input.readVarint();
				this.input.readBytes(len);
				return;
			}
			case CT_LIST:
			case 10: {
				const { elemType, size } = this.readListHeader();
				for (let i = 0; i < size; i++) this.skip(elemType);
				return;
			}
			case 11: {
				const size = this.input.readVarint();
				if (size === 0) return;
				const kv = this.input.readByte();
				const kType = kv >>> 4;
				const vType = kv & 0x0f;
				for (let i = 0; i < size; i++) {
					this.skip(kType);
					this.skip(vType);
				}
				return;
			}
			case CT_STRUCT:
				this.readStruct((_id, fieldType) => this.skip(fieldType));
				return;
			default:
				throw new Error(`Unsupported Thrift compact type: ${type}`);
		}
	}
}

function parquetPhysicalType(type: ParquetColumnType): number {
	switch (type) {
		case "boolean":
			return PARQUET_TYPE.BOOLEAN;
		case "int64":
			return PARQUET_TYPE.INT64;
		case "double":
			return PARQUET_TYPE.DOUBLE;
		case "string":
			return PARQUET_TYPE.BYTE_ARRAY;
	}
}

function columnTypeFromParquet(physicalType: number): ParquetColumnType {
	switch (physicalType) {
		case PARQUET_TYPE.BOOLEAN:
			return "boolean";
		case PARQUET_TYPE.INT64:
			return "int64";
		case PARQUET_TYPE.DOUBLE:
			return "double";
		case PARQUET_TYPE.BYTE_ARRAY:
			return "string";
		default:
			throw new Error(`Unsupported Parquet physical type: ${physicalType}`);
	}
}

/** Encode 1-bit definition levels using RLE runs (valid RLE/Bit-Packing Hybrid). */
function encodeDefinitionLevels(levels: Uint8Array): Uint8Array {
	const out = new ByteWriter(Math.max(16, levels.length));
	let i = 0;
	while (i < levels.length) {
		const value = levels[i]!;
		let count = 1;
		while (i + count < levels.length && levels[i + count] === value) count++;
		out.writeVarint(count << 1);
		out.writeByte(value);
		i += count;
	}
	return out.toUint8Array();
}

/** Decode 1-bit RLE/Bit-Packing Hybrid definition levels. */
function decodeDefinitionLevels(
	input: ByteReader,
	numValues: number,
): Uint8Array {
	const byteLength = input.readUint32LE();
	const end = input.offset + byteLength;
	const levels = new Uint8Array(numValues);
	let written = 0;
	while (written < numValues && input.offset < end) {
		const header = input.readVarint();
		if ((header & 1) === 0) {
			const count = header >>> 1;
			const value = input.readByte();
			for (let i = 0; i < count && written < numValues; i++)
				levels[written++] = value;
		} else {
			const groups = header >>> 1;
			const bytesNeeded = groups; // 8 values per group at bitWidth=1 -> 1 byte per group
			const packed = input.readBytes(bytesNeeded);
			for (
				let byteIdx = 0;
				byteIdx < packed.length && written < numValues;
				byteIdx++
			) {
				const byte = packed[byteIdx]!;
				for (let bit = 0; bit < 8 && written < numValues; bit++) {
					levels[written++] = (byte >>> bit) & 1;
				}
			}
		}
	}
	input.offset = end;
	return levels;
}

/**
 * Infer column specs from rows when no explicit schema is provided.
 * Stable column ordering preserves the first-seen key order.
 */
export function inferParquetColumns(
	rows: readonly Record<string, JsonValue>[],
): ParquetColumnSpec[] {
	const seen = new Map<string, ParquetColumnType | null>();
	for (const row of rows) {
		for (const [key, value] of Object.entries(row)) {
			if (!seen.has(key)) seen.set(key, null);
			if (value === null || value === undefined) continue;
			const current = seen.get(key);
			const inferred: ParquetColumnType =
				typeof value === "boolean"
					? "boolean"
					: typeof value === "number"
						? Number.isInteger(value)
							? "int64"
							: "double"
						: "string";
			if (current === null) {
				seen.set(key, inferred);
			} else if (current !== inferred) {
				if (
					(current === "int64" && inferred === "double") ||
					(current === "double" && inferred === "int64")
				) {
					seen.set(key, "double");
				} else {
					seen.set(key, "string");
				}
			}
		}
	}
	return [...seen.entries()].map(([name, type]) => ({
		name,
		type: type ?? "string",
	}));
}

/** Encode a flat table into spec-compliant binary Apache Parquet bytes. */
export function encodeParquet(
	columns: readonly ParquetColumnSpec[],
	rows: readonly Record<string, JsonValue>[],
	metadata: Record<string, string> = {},
): Uint8Array<ArrayBuffer> {
	const file = new ByteWriter(Math.max(512, rows.length * 64));
	file.writeBytes(PARQUET_MAGIC);

	const columnMetaEntries: Array<{
		spec: ParquetColumnSpec;
		dataPageOffset: number;
		totalSize: number;
	}> = [];
	let totalRowGroupBytes = 0;

	for (const col of columns) {
		const dataPageOffset = file.length;
		const defLevels = new Uint8Array(rows.length);
		const valuesWriter = new ByteWriter(Math.max(32, rows.length * 8));
		let boolByte = 0;
		let boolBit = 0;

		for (let i = 0; i < rows.length; i++) {
			const raw = rows[i]?.[col.name];
			if (raw === null || raw === undefined) {
				defLevels[i] = 0;
				continue;
			}
			defLevels[i] = 1;
			switch (col.type) {
				case "boolean": {
					if (Boolean(raw)) boolByte |= 1 << boolBit;
					boolBit++;
					if (boolBit === 8) {
						valuesWriter.writeByte(boolByte);
						boolByte = 0;
						boolBit = 0;
					}
					break;
				}
				case "int64": {
					const num = typeof raw === "number" ? Math.trunc(raw) : Number(raw);
					valuesWriter.writeInt64LE(BigInt(num));
					break;
				}
				case "double": {
					valuesWriter.writeFloat64LE(Number(raw));
					break;
				}
				case "string": {
					const text = typeof raw === "string" ? raw : JSON.stringify(raw);
					const bytes = encoder.encode(text);
					valuesWriter.writeUint32LE(bytes.byteLength);
					valuesWriter.writeBytes(bytes);
					break;
				}
			}
		}
		if (col.type === "boolean" && boolBit > 0) {
			valuesWriter.writeByte(boolByte);
		}

		const encodedDef = encodeDefinitionLevels(defLevels);
		const encodedValues = valuesWriter.toUint8Array();
		const pagePayload = new ByteWriter(
			4 + encodedDef.byteLength + encodedValues.byteLength,
		);
		pagePayload.writeUint32LE(encodedDef.byteLength);
		pagePayload.writeBytes(encodedDef);
		pagePayload.writeBytes(encodedValues);
		const payloadBytes = pagePayload.toUint8Array();

		const pageHeaderWriter = new ByteWriter(64);
		const headerCompact = new CompactWriter(pageHeaderWriter);
		headerCompact.beginStruct();
		headerCompact.writeI32Field(1, PAGE_TYPE_DATA);
		headerCompact.writeI32Field(2, payloadBytes.byteLength);
		headerCompact.writeI32Field(3, payloadBytes.byteLength);
		headerCompact.writeStructField(5, () => {
			headerCompact.writeI32Field(1, rows.length);
			headerCompact.writeI32Field(2, ENCODING_PLAIN);
			headerCompact.writeI32Field(3, ENCODING_RLE);
			headerCompact.writeI32Field(4, ENCODING_RLE);
		});
		headerCompact.endStruct();
		const headerBytes = pageHeaderWriter.toUint8Array();

		file.writeBytes(headerBytes);
		file.writeBytes(payloadBytes);

		const totalSize = headerBytes.byteLength + payloadBytes.byteLength;
		totalRowGroupBytes += totalSize;
		columnMetaEntries.push({ spec: col, dataPageOffset, totalSize });
	}

	const footerStart = file.length;
	const footer = new CompactWriter(file);
	footer.beginStruct();
	// 1: version = 1
	footer.writeI32Field(1, 1);
	// 2: schema (root + one SchemaElement per column)
	footer.writeListHeader(2, CT_STRUCT, 1 + columns.length);
	footer.beginStruct();
	footer.writeStringField(4, "schema");
	footer.writeI32Field(5, columns.length);
	footer.endStruct();
	for (const col of columns) {
		footer.beginStruct();
		footer.writeI32Field(1, parquetPhysicalType(col.type));
		footer.writeI32Field(3, REPETITION_OPTIONAL);
		footer.writeStringField(4, col.name);
		if (col.type === "string") footer.writeI32Field(6, CONVERTED_TYPE_UTF8);
		footer.endStruct();
	}
	// 3: num_rows
	footer.writeI64Field(3, BigInt(rows.length));
	// 4: row_groups (one RowGroup)
	footer.writeListHeader(4, CT_STRUCT, 1);
	footer.beginStruct();
	footer.writeListHeader(1, CT_STRUCT, columnMetaEntries.length);
	for (const entry of columnMetaEntries) {
		footer.beginStruct();
		footer.writeI64Field(2, BigInt(entry.dataPageOffset));
		footer.writeStructField(3, () => {
			footer.writeI32Field(1, parquetPhysicalType(entry.spec.type));
			footer.writeListHeader(2, CT_I32, 2);
			footer.writeI32(ENCODING_RLE);
			footer.writeI32(ENCODING_PLAIN);
			footer.writeListHeader(3, CT_BINARY, 1);
			footer.writeString(entry.spec.name);
			footer.writeI32Field(4, CODEC_UNCOMPRESSED);
			footer.writeI64Field(5, BigInt(rows.length));
			footer.writeI64Field(6, BigInt(entry.totalSize));
			footer.writeI64Field(7, BigInt(entry.totalSize));
			footer.writeI64Field(9, BigInt(entry.dataPageOffset));
		});
		footer.endStruct();
	}
	footer.writeI64Field(2, BigInt(totalRowGroupBytes));
	footer.writeI64Field(3, BigInt(rows.length));
	footer.endStruct();

	// 5: key_value_metadata
	const kvEntries = Object.entries(metadata);
	if (kvEntries.length > 0) {
		footer.writeListHeader(5, CT_STRUCT, kvEntries.length);
		for (const [key, value] of kvEntries) {
			footer.beginStruct();
			footer.writeStringField(1, key);
			footer.writeStringField(2, value);
			footer.endStruct();
		}
	}
	// 6: created_by
	footer.writeStringField(6, "tedix-retention");
	footer.endStruct();

	const footerLength = file.length - footerStart;
	file.writeUint32LE(footerLength);
	file.writeBytes(PARQUET_MAGIC);
	return file.toUint8Array();
}

function hasMagic(bytes: Uint8Array, offset: number): boolean {
	return (
		bytes[offset] === PARQUET_MAGIC[0] &&
		bytes[offset + 1] === PARQUET_MAGIC[1] &&
		bytes[offset + 2] === PARQUET_MAGIC[2] &&
		bytes[offset + 3] === PARQUET_MAGIC[3]
	);
}

/** Decode a flat Parquet file written by `encodeParquet` (or compatible UNCOMPRESSED PLAIN writers). */
export function decodeParquet(bytes: Uint8Array): ParquetDecodedFile {
	if (bytes.byteLength < 12) throw new Error("Invalid Parquet file: too short");
	if (!hasMagic(bytes, 0) || !hasMagic(bytes, bytes.byteLength - 4))
		throw new Error("Invalid Parquet file: bad magic bytes");
	const footerLen = new DataView(
		bytes.buffer,
		bytes.byteOffset + bytes.byteLength - 8,
		4,
	).getUint32(0, true);
	const footerStart = bytes.byteLength - 8 - footerLen;
	if (footerStart < 4)
		throw new Error("Invalid Parquet file: footer length out of bounds");

	const reader = new ByteReader(bytes);
	reader.offset = footerStart;
	const compact = new CompactReader(reader);

	const columns: ParquetColumnSpec[] = [];
	const rowGroups: Array<{
		numRows: number;
		columns: Array<{
			name: string;
			physicalType: number;
			codec: number;
			numValues: number;
			dataPageOffset: number;
		}>;
	}> = [];
	const metadata: Record<string, string> = {};

	compact.readStruct((fieldId, fieldType) => {
		if (fieldId === 2 && fieldType === CT_LIST) {
			const { size } = compact.readListHeader();
			for (let i = 0; i < size; i++) {
				let name = "";
				let physicalType: number | null = null;
				let isRoot = false;
				compact.readStruct((sfId, sfType) => {
					if (sfId === 1 && sfType === CT_I32) physicalType = compact.readI32();
					else if (sfId === 4 && sfType === CT_BINARY)
						name = compact.readString();
					else if (sfId === 5 && sfType === CT_I32) {
						compact.readI32();
						isRoot = true;
					} else compact.skip(sfType);
				});
				if (!isRoot && physicalType !== null) {
					columns.push({
						name,
						type: columnTypeFromParquet(physicalType),
					});
				}
			}
		} else if (fieldId === 4 && fieldType === CT_LIST) {
			const { size } = compact.readListHeader();
			for (let rg = 0; rg < size; rg++) {
				let rgRows = 0;
				const rgCols: Array<{
					name: string;
					physicalType: number;
					codec: number;
					numValues: number;
					dataPageOffset: number;
				}> = [];
				compact.readStruct((rgField, rgType) => {
					if (rgField === 1 && rgType === CT_LIST) {
						const colList = compact.readListHeader();
						for (let c = 0; c < colList.size; c++) {
							let name = "";
							let physicalType: number = PARQUET_TYPE.BYTE_ARRAY;
							let codec = CODEC_UNCOMPRESSED;
							let numValues = 0;
							let dataPageOffset = 0;
							compact.readStruct((ccField, ccType) => {
								if (ccField === 3 && ccType === CT_STRUCT) {
									compact.readStruct((cmField, cmType) => {
										if (cmField === 1 && cmType === CT_I32)
											physicalType = compact.readI32();
										else if (cmField === 3 && cmType === CT_LIST) {
											const path = compact.readListHeader();
											const parts: string[] = [];
											for (let p = 0; p < path.size; p++)
												parts.push(compact.readString());
											name = parts.join(".");
										} else if (cmField === 4 && cmType === CT_I32)
											codec = compact.readI32();
										else if (cmField === 5 && cmType === CT_I64)
											numValues = Number(compact.readI64());
										else if (cmField === 9 && cmType === CT_I64)
											dataPageOffset = Number(compact.readI64());
										else compact.skip(cmType);
									});
								} else compact.skip(ccType);
							});
							rgCols.push({
								name,
								physicalType,
								codec,
								numValues,
								dataPageOffset,
							});
						}
					} else if (rgField === 3 && rgType === CT_I64) {
						rgRows = Number(compact.readI64());
					} else compact.skip(rgType);
				});
				rowGroups.push({ numRows: rgRows, columns: rgCols });
			}
		} else if (fieldId === 5 && fieldType === CT_LIST) {
			const { size } = compact.readListHeader();
			for (let i = 0; i < size; i++) {
				let key = "";
				let value = "";
				compact.readStruct((kvId, kvType) => {
					if (kvId === 1 && kvType === CT_BINARY) key = compact.readString();
					else if (kvId === 2 && kvType === CT_BINARY)
						value = compact.readString();
					else compact.skip(kvType);
				});
				if (key) metadata[key] = value;
			}
		} else compact.skip(fieldType);
	});

	const rows: Record<string, JsonValue>[] = [];
	for (const rg of rowGroups) {
		const baseRowIndex = rows.length;
		for (let i = 0; i < rg.numRows; i++) rows.push({});

		for (const col of rg.columns) {
			if (col.codec !== CODEC_UNCOMPRESSED)
				throw new Error(`Unsupported Parquet codec: ${col.codec}`);
			reader.offset = col.dataPageOffset;
			let numValues = col.numValues;
			let pageType = PAGE_TYPE_DATA;
			compact.readStruct((phId, phType) => {
				if (phId === 1 && phType === CT_I32) pageType = compact.readI32();
				else if (phId === 5 && phType === CT_STRUCT) {
					compact.readStruct((dpId, dpType) => {
						if (dpId === 1 && dpType === CT_I32) numValues = compact.readI32();
						else compact.skip(dpType);
					});
				} else compact.skip(phType);
			});
			if (pageType !== PAGE_TYPE_DATA)
				throw new Error(`Unsupported Parquet page type: ${pageType}`);

			const defLevels = decodeDefinitionLevels(reader, numValues);
			let boolByte = 0;
			let boolBit = 8;

			for (let i = 0; i < numValues; i++) {
				const target = rows[baseRowIndex + i]!;
				if (defLevels[i] === 0) {
					target[col.name] = null;
					continue;
				}
				switch (col.physicalType) {
					case PARQUET_TYPE.BOOLEAN: {
						if (boolBit === 8) {
							boolByte = reader.readByte();
							boolBit = 0;
						}
						target[col.name] = Boolean((boolByte >>> boolBit) & 1);
						boolBit++;
						break;
					}
					case PARQUET_TYPE.INT64: {
						target[col.name] = Number(reader.readInt64LE());
						break;
					}
					case PARQUET_TYPE.DOUBLE: {
						target[col.name] = reader.readFloat64LE();
						break;
					}
					case PARQUET_TYPE.BYTE_ARRAY: {
						const len = reader.readUint32LE();
						target[col.name] = decoder.decode(reader.readBytes(len));
						break;
					}
					default:
						throw new Error(
							`Unsupported Parquet physical type: ${col.physicalType}`,
						);
				}
			}
		}
	}

	return { columns, rows, metadata };
}
