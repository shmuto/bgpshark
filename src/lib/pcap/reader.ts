/**
 * Binary reader utility for parsing pcap and protocol data.
 * Wraps DataView with convenient methods and position tracking.
 */
import { ipv4Text } from './shared-values'

/**
 * The DataView over the buffer most recently read from.
 *
 * A capture is one ArrayBuffer, and decoding it makes a reader for every
 * message, attribute and capability in it — millions on a large capture. Each
 * used to bring its own DataView, and creating those was a quarter of decode
 * time. Readers now share one view of the whole buffer and keep their own
 * window into it. One entry is enough: everything but the occasional
 * reassembled message reads from the same buffer.
 */
let sharedBuffer: ArrayBufferLike | null = null
let sharedView: DataView | null = null
function viewOf(buffer: ArrayBufferLike): DataView {
  if (buffer !== sharedBuffer) {
    sharedBuffer = buffer
    sharedView = new DataView(buffer)
  }
  return sharedView!
}

export class BinaryReader {
  /** A view of the whole underlying buffer, shared with other readers. */
  private view: DataView
  /** Where this reader's bytes start and end within `view`. */
  private base: number
  private end: number
  private _offset: number
  private _littleEndian: boolean

  constructor(
    buffer: ArrayBuffer | Uint8Array | DataView,
    littleEndian = true,
    base?: number,
    length?: number
  ) {
    if (buffer instanceof Uint8Array) {
      this.view = viewOf(buffer.buffer)
      this.base = buffer.byteOffset
      this.end = buffer.byteOffset + buffer.byteLength
    } else if (buffer instanceof DataView) {
      this.view = buffer
      this.base = base ?? buffer.byteOffset
      this.end = this.base + (length ?? buffer.byteLength)
    } else {
      this.view = viewOf(buffer)
      this.base = 0
      this.end = buffer.byteLength
    }
    this._offset = 0
    this._littleEndian = littleEndian
  }

  /** Get current read position */
  get offset(): number {
    return this._offset
  }

  /** Get total buffer length */
  get length(): number {
    return this.end - this.base
  }

  /** Get remaining bytes from current position */
  remaining(): number {
    return this.end - this.base - this._offset
  }

  /** Check if there are enough bytes to read */
  hasBytes(count: number): boolean {
    return this.remaining() >= count
  }

  /** Set endianness for multi-byte reads */
  setLittleEndian(value: boolean): void {
    this._littleEndian = value
  }

  /** Move to absolute position */
  seek(offset: number): void {
    if (offset < 0 || offset > this.length) {
      throw new RangeError(`Seek offset ${offset} out of bounds (0-${this.length})`)
    }
    this._offset = offset
  }

  /** Skip bytes from current position */
  skip(count: number): void {
    if (this._offset + count > this.length) {
      throw new RangeError(`Skip would exceed buffer bounds`)
    }
    this._offset += count
  }

  /** Read unsigned 8-bit integer */
  readUint8(): number {
    if (!this.hasBytes(1)) {
      throw new RangeError('Buffer underflow: cannot read Uint8')
    }
    const value = this.view.getUint8(this.base + this._offset)
    this._offset += 1
    return value
  }

  /** Read unsigned 16-bit integer */
  readUint16(): number {
    if (!this.hasBytes(2)) {
      throw new RangeError('Buffer underflow: cannot read Uint16')
    }
    const value = this.view.getUint16(this.base + this._offset, this._littleEndian)
    this._offset += 2
    return value
  }

  /** Read unsigned 24-bit big-endian integer */
  readUint24(): number {
    if (!this.hasBytes(3)) {
      throw new RangeError('Buffer underflow: cannot read Uint24')
    }
    const at = this.base + this._offset
    const view = this.view
    this._offset += 3
    return (view.getUint8(at) << 16) | view.getUint16(at + 1, false)
  }

  /** Read unsigned 32-bit integer */
  readUint32(): number {
    if (!this.hasBytes(4)) {
      throw new RangeError('Buffer underflow: cannot read Uint32')
    }
    const value = this.view.getUint32(this.base + this._offset, this._littleEndian)
    this._offset += 4
    return value
  }

  /** Read signed 32-bit integer */
  readInt32(): number {
    if (!this.hasBytes(4)) {
      throw new RangeError('Buffer underflow: cannot read Int32')
    }
    const value = this.view.getInt32(this.base + this._offset, this._littleEndian)
    this._offset += 4
    return value
  }

  /**
   * The next `length` bytes, at most four, as the top bytes of a 32-bit
   * integer with zeros below: an IPv4 prefix's network address as the NLRI
   * encodes it, cut at its mask. Read in place rather than through
   * `readBytes`, whose view per call was an allocation per route.
   */
  readAddressBits(length: number): number {
    if (length > 4 || !this.hasBytes(length)) {
      throw new RangeError(`Buffer underflow: cannot read ${length} address bytes`)
    }
    const at = this.base + this._offset
    let bits = 0
    for (let i = 0; i < 4; i++) bits = (bits << 8) | (i < length ? this.view.getUint8(at + i) : 0)
    this._offset += length
    return bits
  }

  readBytes(length: number): Uint8Array {
    if (!this.hasBytes(length)) {
      throw new RangeError(`Buffer underflow: cannot read ${length} bytes`)
    }
    const result = new Uint8Array(this.view.buffer, this.base + this._offset, length)
    this._offset += length
    return result
  }

  /** Read IPv4 address as dotted-decimal string */
  readIpv4Address(): string {
    if (!this.hasBytes(4)) {
      throw new RangeError('Buffer underflow: cannot read 4 bytes')
    }
    // Read in place: a view for four bytes cost more than the address.
    const at = this.base + this._offset
    const view = this.view
    this._offset += 4
    return ipv4Text(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3))
  }

  /** Read IPv6 address as hex string */
  readIpv6Address(): string {
    const bytes = this.readBytes(16)
    const groups: string[] = []
    for (let i = 0; i < 16; i += 2) {
      const value = (bytes[i] << 8) | bytes[i + 1]
      groups.push(value.toString(16))
    }
    return groups.join(':')
  }

  /** Check if there are more bytes to read */
  hasMore(): boolean {
    return this._offset < this.length
  }

  /** Get current position */
  getPosition(): number {
    return this._offset
  }

  /** Check whether the next 16 bytes are all 0xff (BGP message marker) without allocating a view. */
  hasBgpMarker(): boolean {
    if (!this.hasBytes(16)) return false
    const at = this.base + this._offset
    const view = this.view
    return (
      view.getUint32(at, false) === 0xffffffff &&
      view.getUint32(at + 4, false) === 0xffffffff &&
      view.getUint32(at + 8, false) === 0xffffffff &&
      view.getUint32(at + 12, false) === 0xffffffff
    )
  }

  /** Peek at bytes without advancing position */
  peek(length: number): Uint8Array {
    if (!this.hasBytes(length)) {
      throw new RangeError(`Buffer underflow: cannot peek ${length} bytes`)
    }
    return new Uint8Array(this.view.buffer, this.base + this._offset, length)
  }

  /** Peek Uint16 at specific offset from current position */
  peekUint16At(relativeOffset: number): number {
    const absoluteOffset = this._offset + relativeOffset
    if (absoluteOffset + 2 > this.length) {
      throw new RangeError('Peek would exceed buffer bounds')
    }
    return this.view.getUint16(this.base + absoluteOffset, this._littleEndian)
  }

  /** Create a sub-reader for a portion of the buffer without allocating an intermediate Uint8Array. */
  subReader(length: number): BinaryReader {
    if (!this.hasBytes(length)) {
      throw new RangeError(`Buffer underflow: cannot read ${length} bytes`)
    }
    const start = this.base + this._offset
    this._offset += length
    return new BinaryReader(this.view, this._littleEndian, start, length)
  }
}
