import type { ByteReader, ByteWriter } from "./parquet-binary";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Thrift Compact Protocol types
const CT_TRUE = 1;
const CT_FALSE = 2;
export const CT_I32 = 5;
export const CT_I64 = 6;
export const CT_BINARY = 8;
export const CT_LIST = 9;
export const CT_STRUCT = 12;

export class CompactWriter {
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

export class CompactReader {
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
