const crcTable = Uint32Array.from({ length: 256 }, (_, seed) => {
  let value = seed;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

export function evidenceZip(files: Array<{ name: string; bytes: Buffer }>) {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const { name, bytes } of files) {
    const filename = Buffer.from(name, "utf8");
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    crc = (crc ^ 0xffffffff) >>> 0;
    const entry = Buffer.alloc(30), index = Buffer.alloc(46);
    entry.writeUInt32LE(0x04034b50); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(0x800, 6); entry.writeUInt16LE(33, 12);
    entry.writeUInt32LE(crc, 14); entry.writeUInt32LE(bytes.length, 18); entry.writeUInt32LE(bytes.length, 22); entry.writeUInt16LE(filename.length, 26);
    index.writeUInt32LE(0x02014b50); index.writeUInt16LE(20, 4); entry.copy(index, 6, 4, 30); index.writeUInt32LE(offset, 42);
    local.push(entry, filename, bytes);
    central.push(index, filename);
    offset += entry.length + filename.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.reduce((total, entry) => total + entry.length, 0), 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}
