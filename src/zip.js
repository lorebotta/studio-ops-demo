function sanitizePath(value, fallback = "file") {
  const raw = String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\.\.+/g, ".")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");

  const cleaned = raw
    .split("/")
    .map((part) =>
      part
        .trim()
        .replace(/[<>:"|?*\x00-\x1F]/g, "_")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .join("/");

  return cleaned || fallback;
}

function crc32(buffer) {
  let table = crc32._table;
  if (!table) {
    table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let j = 0; j < 8; j += 1) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    crc32._table = table;
  }

  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buffer.length; i += 1) {
    const idx = (crc ^ buffer[i]) & 0xFF;
    crc = (crc >>> 8) ^ table[idx];
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function dosDateTime(value) {
  const d = value instanceof Date ? value : new Date(value || Date.now());
  const date = Number.isFinite(d.getTime()) ? d : new Date();

  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = Math.min(12, Math.max(1, date.getMonth() + 1));
  const day = Math.min(31, Math.max(1, date.getDate()));
  const hours = Math.min(23, Math.max(0, date.getHours()));
  const minutes = Math.min(59, Math.max(0, date.getMinutes()));
  const seconds = Math.min(59, Math.max(0, date.getSeconds()));

  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  const dosTime = (hours << 11) | (minutes << 5) | Math.floor(seconds / 2);

  return { dosDate, dosTime };
}

function createZipBuffer(files) {
  const items = Array.isArray(files) ? files : [];
  if (!items.length) {
    throw new Error("createZipBuffer richiede almeno un file");
  }
  if (items.length > 0xffff) {
    throw new Error("Troppi file per un archivio ZIP standard");
  }

  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const file of items) {
    const name = sanitizePath(file && file.name, "file.txt");
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(file && file.data)
      ? file.data
      : Buffer.from(String(file && file.data ? file.data : ""), "utf8");
    const mtime = file && file.mtime ? file.mtime : null;
    const { dosDate, dosTime } = dosDateTime(mtime);
    const crc = crc32(data);
    const size = data.length >>> 0;
    if (size !== data.length) {
      throw new Error(`File troppo grande per ZIP standard: ${name}`);
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract
    localHeader.writeUInt16LE(0, 6); // General purpose bit flag
    localHeader.writeUInt16LE(0, 8); // Compression method (store)
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract
    centralHeader.writeUInt16LE(0, 8); // General purpose bit flag
    centralHeader.writeUInt16LE(0, 10); // Compression method
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number
    centralHeader.writeUInt16LE(0, 36); // Internal attrs
    centralHeader.writeUInt32LE(0, 38); // External attrs
    centralHeader.writeUInt32LE(offset >>> 0, 42); // Relative offset

    localChunks.push(localHeader, nameBuf, data);
    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralSize = centralChunks.reduce((sum, buf) => sum + buf.length, 0);
  const centralOffset = offset;

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  end.writeUInt16LE(0, 4); // Number of this disk
  end.writeUInt16LE(0, 6); // Number of the disk with the start
  end.writeUInt16LE(items.length, 8); // Entries on this disk
  end.writeUInt16LE(items.length, 10); // Total entries
  end.writeUInt32LE(centralSize >>> 0, 12);
  end.writeUInt32LE(centralOffset >>> 0, 16);
  end.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localChunks, ...centralChunks, end]);
}

module.exports = { createZipBuffer, sanitizePath };
