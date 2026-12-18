import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { type ByteReader, ByteWriter } from "./parquet-binary";
import { PARQUET_TYPE, type ParquetColumnSpec } from "./parquet-schema";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

/** Write the definition levels followed by the non-null PLAIN values. */
export function encodeColumnPayload(
	col: ParquetColumnSpec,
	rows: readonly Record<string, JsonValue>[],
): Uint8Array<ArrayBuffer> {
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
	return pagePayload.toUint8Array();
}

/** Read one column's payload into the row group's existing records. */
export function decodeColumnPayload(
	reader: ByteReader,
	column: { name: string; physicalType: number },
	numValues: number,
	rows: Record<string, JsonValue>[],
	rowOffset: number,
): void {
	const defLevels = decodeDefinitionLevels(reader, numValues);
	let boolByte = 0;
	let boolBit = 8;

	for (let i = 0; i < numValues; i++) {
		const target = rows[rowOffset + i]!;
		if (defLevels[i] === 0) {
			target[column.name] = null;
			continue;
		}
		switch (column.physicalType) {
			case PARQUET_TYPE.BOOLEAN: {
				if (boolBit === 8) {
					boolByte = reader.readByte();
					boolBit = 0;
				}
				target[column.name] = Boolean((boolByte >>> boolBit) & 1);
				boolBit++;
				break;
			}
			case PARQUET_TYPE.INT64: {
				target[column.name] = Number(reader.readInt64LE());
				break;
			}
			case PARQUET_TYPE.DOUBLE: {
				target[column.name] = reader.readFloat64LE();
				break;
			}
			case PARQUET_TYPE.BYTE_ARRAY: {
				const len = reader.readUint32LE();
				target[column.name] = decoder.decode(reader.readBytes(len));
				break;
			}
			default:
				throw new Error(
					`Unsupported Parquet physical type: ${column.physicalType}`,
				);
		}
	}
}
