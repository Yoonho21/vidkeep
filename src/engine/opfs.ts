// OPFS(브라우저 내부 파일 저장소)에 순차/위치 쓰기. 지원하지 않으면 메모리로 대체한다.

export interface SinkFile {
  name: string;
  size: number;
  /** true면 OPFS에 저장되어 다른 문서(호스트)에서 이름으로 열 수 있다 */
  readonly persistent: boolean;
  write(data: Uint8Array, at?: number): void;
  /** 크기를 줄인다 (다시 받기 전에 비울 때) */
  truncate(size: number): void;
  /** 지금까지 쓴 내용을 디스크에 확실히 쓴다 (이어받기 기록을 남기기 전에) */
  flush(): void;
  close(): Promise<void>;
  /** 위치에서 읽기 (OPFS 파일만. 복구할 때 파일 구조를 살핀다) */
  readAt?(at: number, len: number): Uint8Array;
  /** 닫은 뒤 읽기용 Blob */
  blob(): Promise<Blob>;
  remove(): Promise<void>;
}

let opfsOk: boolean | undefined;
async function root(): Promise<FileSystemDirectoryHandle | undefined> {
  if (opfsOk === false) return undefined;
  try {
    const r = await navigator.storage.getDirectory();
    opfsOk = true;
    return r;
  } catch {
    opfsOk = false;
    return undefined;
  }
}

class OpfsFile implements SinkFile {
  size = 0;
  readonly persistent = true;
  private closed = false;
  constructor(
    public name: string,
    private dir: FileSystemDirectoryHandle,
    private fh: FileSystemFileHandle,
    private h: FileSystemSyncAccessHandle,
  ) {}
  write(data: Uint8Array, at?: number) {
    const pos = at ?? this.size;
    let off = 0;
    while (off < data.length) off += this.h.write(data.subarray(off), { at: pos + off });
    this.size = Math.max(this.size, pos + data.length);
  }
  truncate(size: number) {
    this.h.truncate(size);
    this.size = Math.min(this.size, size);
  }
  flush() {
    this.h.flush();
  }
  readAt(at: number, len: number) {
    const b = new Uint8Array(Math.max(0, Math.min(len, this.size - at)));
    const n = this.h.read(b, { at });
    return b.subarray(0, n);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.h.flush();
    this.h.close();
  }
  async blob() {
    await this.close();
    return this.fh.getFile();
  }
  async remove() {
    await this.close();
    await this.dir.removeEntry(this.name).catch(() => {});
  }
}

class MemoryFile implements SinkFile {
  size = 0;
  readonly persistent = false;
  private chunks: { at: number; data: Uint8Array }[] = [];
  constructor(public name: string) {}
  write(data: Uint8Array, at?: number) {
    const pos = at ?? this.size;
    this.chunks.push({ at: pos, data: data.slice() });
    this.size = Math.max(this.size, pos + data.length);
  }
  truncate(size: number) {
    this.chunks = this.chunks.filter((c) => c.at < size).map((c) => (c.at + c.data.length > size ? { at: c.at, data: c.data.subarray(0, size - c.at) } : c));
    this.size = Math.min(this.size, size);
  }
  flush() {}
  async close() {}
  async blob() {
    // 순차 쓰기만 있으면 그대로 이어 붙이고, 위치 쓰기가 있으면 한 버퍼로 합친다
    const sequential = this.chunks.every((c, i, a) => i === 0 ? c.at === 0 : c.at === a[i - 1].at + a[i - 1].data.length);
    if (sequential) return new Blob(this.chunks.map((c) => c.data));
    const buf = new Uint8Array(this.size);
    for (const c of this.chunks) buf.set(c.data, c.at);
    return new Blob([buf]);
  }
  async remove() {
    this.chunks = [];
  }
}

/** keep: 이미 있는 파일을 비우지 않고 이어 쓴다 (이어받기) */
export async function createSink(name: string, opts: { keep?: boolean } = {}): Promise<SinkFile> {
  const dir = await root();
  if (dir) {
    try {
      const fh = await dir.getFileHandle(name, { create: true });
      const h = await fh.createSyncAccessHandle();
      if (!opts.keep) h.truncate(0);
      const f = new OpfsFile(name, dir, fh, h);
      f.size = opts.keep ? h.getSize() : 0;
      return f;
    } catch {
      /* 메모리로 대체 */
    }
  }
  return new MemoryFile(name);
}

export async function removeOpfs(name: string) {
  const dir = await root();
  await dir?.removeEntry(name).catch(() => {});
}

/** 이전 실행에서 남은 임시 파일 정리 */
export async function cleanupOpfs(keep: Set<string> = new Set()) {
  const dir = await root();
  if (!dir) return;
  for await (const [name] of (dir as any).entries()) {
    if (name.startsWith("vk-") && !keep.has(name)) await dir.removeEntry(name).catch(() => {});
  }
}
