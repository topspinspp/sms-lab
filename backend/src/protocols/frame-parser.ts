/**
 * Streaming TCP length-prefixed frame parser for CMPP, SGIP, and SMGP.
 * All three Chinese carrier protocols share a 4-byte Big-Endian Total_Length prefix.
 */
export class LengthPrefixedFrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly minLen: number;
  private readonly maxLen: number;

  constructor(minLen = 12, maxLen = 65536) {
    this.minLen = minLen;
    this.maxLen = maxLen;
  }

  push(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: Buffer[] = [];

    while (this.buffer.length >= 4) {
      const totalLen = this.buffer.readUInt32BE(0);
      if (totalLen < this.minLen || totalLen > this.maxLen) {
        this.buffer = Buffer.alloc(0);
        throw new Error(
          `Invalid protocol frame length: ${totalLen} (expected ${this.minLen}..${this.maxLen})`
        );
      }
      if (this.buffer.length < totalLen) {
        break;
      }
      const frame = Buffer.from(this.buffer.subarray(0, totalLen));
      frames.push(frame);
      this.buffer =
        this.buffer.length === totalLen
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(totalLen));
    }

    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
