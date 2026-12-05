declare module "m3u8-parser" {
  export class Parser {
    manifest: any;
    push(text: string): void;
    end(): void;
  }
}
declare module "mpd-parser" {
  export function parse(text: string, opts?: { manifestUri?: string }): any;
}
declare module "mux.js" {
  const muxjs: any;
  export default muxjs;
}

interface FileSystemSyncAccessHandle {
  write(buffer: BufferSource, opts?: { at?: number }): number;
  read(buffer: BufferSource, opts?: { at?: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}
interface FileSystemFileHandle {
  createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle>;
}
