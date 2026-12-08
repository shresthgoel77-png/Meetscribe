const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { corpusError } = require('./corpus-limits');

// Read the selected file descriptor once. A file growing after stat cannot grow our buffer.
async function readBoundedFile(file, byteLimit, { optional = false } = {}) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
    const initial = await handle.stat({ bigint: true });
    if (!initial.isFile()) throw corpusError('FILE_UNREADABLE');
    if (initial.size > BigInt(byteLimit)) throw corpusError('FILE_TOO_LARGE');
    const bytes = Buffer.alloc(Number(initial.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw corpusError('DOCUMENT_CHANGED');
      offset += bytesRead;
    }
    const final = await handle.stat({ bigint: true });
    if (final.size !== initial.size || final.mtimeNs !== initial.mtimeNs || final.ctimeNs !== initial.ctimeNs) {
      throw corpusError('DOCUMENT_CHANGED');
    }
    return bytes;
  } catch (error) {
    if (optional && !handle && error?.code === 'ENOENT') return null;
    if (error?.code === 'FILE_TOO_LARGE' || error?.code === 'DOCUMENT_CHANGED') throw error;
    throw corpusError('FILE_UNREADABLE');
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

module.exports = { readBoundedFile };
