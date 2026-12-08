/// <reference lib="webworker" />
// Disk-backed export writer: bytes go straight into a file in the browser's private storage (OPFS)
// through a sync access handle, so nothing piles up in memory however long the video is.
// createSyncAccessHandle() is available in dedicated workers since Safari 15.2, Chrome 102, Firefox 111.
// (Safari before 17 returned promises from these methods; awaiting a plain value is harmless.)

type Msg = { type: 'open'; name: string } | { type: 'write'; data: Uint8Array; position: number } | { type: 'close' };

type Handle = {
  write(b: Uint8Array, o: { at: number }): number | Promise<number>;
  flush(): void | Promise<void>;
  close(): void | Promise<void>;
};

let handle: Handle | null = null;

self.onmessage = async (ev: MessageEvent<Msg>) => {
  const m = ev.data;
  try {
    if (m.type === 'open') {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(m.name, { create: true });
      handle = await (fh as unknown as { createSyncAccessHandle(): Promise<Handle> }).createSyncAccessHandle();
    } else if (m.type === 'write') {
      if (!handle) throw new Error('export file is not open');
      let off = 0;
      while (off < m.data.byteLength) {
        const n = await handle.write(m.data.subarray(off), { at: m.position + off });
        if (!(n > 0)) throw new Error('Could not write to storage (the device may be full).');
        off += n;
      }
    } else if (m.type === 'close') {
      await handle?.flush();
      await handle?.close();
      handle = null;
    }
    (self as unknown as Worker).postMessage({ ok: true });
  } catch (e) {
    (self as unknown as Worker).postMessage({ ok: false, error: (e as Error)?.message ?? String(e) });
  }
};
