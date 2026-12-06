// Streaming 8-bit RGBA PNG writer built on the browser's CompressionStream (zlib "deflate").
// Writes exact RGBA bytes - canvas.toBlob() must never be used for MVTX textures (premultiplied alpha).
(function (MV) {
  'use strict';

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32Update(crc, bytes) {
    let c = crc ^ 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function u32be(value) {
    return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
  }

  function chunk(type, data) {
    const typeBytes = new TextEncoder().encode(type);
    let crc = crc32Update(0, typeBytes);
    crc = crc32Update(crc, data);
    return [u32be(data.length), typeBytes, data, u32be(crc)];
  }

  class PngStreamWriter {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.rows = 0;
      this.parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
      const ihdr = new Uint8Array(13);
      ihdr.set(u32be(width), 0);
      ihdr.set(u32be(height), 4);
      ihdr.set([8, 6, 0, 0, 0], 8);
      this.parts.push(...chunk('IHDR', ihdr));
      this.stream = new CompressionStream('deflate');
      this.writer = this.stream.writable.getWriter();
      this.buffer = new Uint8Array(Math.max(1 << 20, width * 4 + 1));
      this.used = 0;
      this.reading = this._collect();
    }

    async _collect() {
      const reader = this.stream.readable.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.parts.push(...chunk('IDAT', value));
      }
    }

    async writeRow(row) {
      if (row.length !== this.width * 4) throw new Error('row has the wrong length');
      if (this.used + row.length + 1 > this.buffer.length) await this._flush();
      this.buffer[this.used] = 0; // filter type 0
      this.buffer.set(row, this.used + 1);
      this.used += row.length + 1;
      this.rows++;
    }

    async _flush() {
      if (this.used === 0) return;
      await this.writer.write(this.buffer.slice(0, this.used));
      this.used = 0;
    }

    async finish() {
      if (this.rows !== this.height) throw new Error(`wrote ${this.rows} rows, expected ${this.height}`);
      await this._flush();
      await this.writer.close();
      await this.reading;
      this.parts.push(...chunk('IEND', new Uint8Array(0)));
      return new Blob(this.parts, { type: 'image/png' });
    }

    async abort() {
      try {
        await this.writer.abort();
      } catch (e) {
        // already closed
      }
      this.parts = [];
    }
  }

  MV.png = { PngStreamWriter, crc32Update };
})(globalThis.MV = globalThis.MV || {});
