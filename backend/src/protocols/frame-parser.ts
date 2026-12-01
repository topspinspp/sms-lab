const EMPTY_BUFFER = Buffer.alloc(0);

/**
 * Streaming TCP length-prefixed frame parser for CMPP, SGIP, and SMGP.
 * All three Chinese carrier protocols share a 4-byte Big-Endian Total_Length prefix.
 * Scans using a cursor offset so bursts of pipelined frames execute in O(N) time
 * with zero per-frame Buffer reallocation.
 */
export class LengthPrefixedFrameParser {
  private buffer: Buffer = EMPTY_BUFFER;
  private readonly minLen: number;
  private readonly maxLen: number;

  constructor(minLen = 12, maxLen = 65536) {
    this.minLen = minLen;
    this.maxLen = maxLen;
  }

  /**
   * Zero-copy hot-path parser: invokes `onFrame` with a slice view into the
   * current chunk/buffer for each complete PDU, copying leftover partial bytes
   * at most once per call.
   */
  pushInto(chunk: Buffer, onFrame: (frame: Buffer) => void): void {
    if (chunk.length === 0) return;
    const buf = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const bufLen = buf.length;
    let offset = 0;

    while (bufLen - offset >= 4) {
      const totalLen = buf.readUInt32BE(offset);
      if (totalLen < this.minLen || totalLen > this.maxLen) {
        this.buffer = EMPTY_BUFFER;
        throw new Error(
          `Invalid protocol frame length: ${totalLen} (expected ${this.minLen}..${this.maxLen})`
        );
      }
      if (bufLen - offset < totalLen) {
        break;
      }
      onFrame(buf.subarray(offset, offset + totalLen));
      offset += totalLen;
    }

    if (offset >= bufLen) {
      this.buffer = EMPTY_BUFFER;
    } else if (offset === 0) {
      // Single incomplete chunk still retained for next packet
      this.buffer = Buffer.from(buf);
    } else {
      this.buffer = Buffer.from(buf.subarray(offset));
    }
  }

  push(chunk: Buffer): Buffer[] {
    const frames: Buffer[] = [];
    this.pushInto(chunk, (view) => {
      frames.push(Buffer.from(view));
    });
    return frames;
  }

  reset(): void {
    this.buffer = EMPTY_BUFFER;
  }
}
