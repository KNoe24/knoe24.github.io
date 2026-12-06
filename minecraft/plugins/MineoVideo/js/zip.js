// Minimal ZIP writer (STORE method). PNG data is already deflated, so storing is the right choice;
// large Blobs are referenced, never copied. Archives are limited to 4 GiB (no Zip64).
(function (MV) {
  'use strict';

  async function crcOf(data) {
    if (data instanceof Uint8Array) return { crc: MV.png.crc32Update(0, data), size: data.length };
    let crc = 0;
    let size = 0;
    const reader = data.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      crc = MV.png.crc32Update(crc, value);
      size += value.length;
    }
    return { crc, size };
  }

  function dosDateTime(date) {
    const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
    const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    return { time, day };
  }

  /** entries: [{ name, data: Uint8Array | Blob | string }] -> Blob */
  async function buildZip(entries, onProgress) {
    const parts = [];
    const central = [];
    const encoder = new TextEncoder();
    const { time, day } = dosDateTime(new Date());
    let offset = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
      const name = encoder.encode(entry.name);
      const { crc, size } = await crcOf(data);
      if (offset + size > 0xfffffff0) throw new Error('archive larger than 4 GiB');
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true); // UTF-8 names
      local.setUint16(8, 0, true); // STORE
      local.setUint16(10, time, true);
      local.setUint16(12, day, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, size, true);
      local.setUint32(22, size, true);
      local.setUint16(26, name.length, true);
      local.setUint16(28, 0, true);
      parts.push(new Uint8Array(local.buffer), name, data);

      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint16(10, 0, true);
      cen.setUint16(12, time, true);
      cen.setUint16(14, day, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, size, true);
      cen.setUint32(24, size, true);
      cen.setUint16(28, name.length, true);
      cen.setUint32(42, offset, true);
      central.push(new Uint8Array(cen.buffer), name);
      offset += 30 + name.length + size;
      if (onProgress) onProgress((i + 1) / entries.length);
    }
    const centralSize = central.reduce((n, p) => n + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  }

  MV.zip = { buildZip };
})(globalThis.MV = globalThis.MV || {});
