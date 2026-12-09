// 형식 선언이 없는 외부 라이브러리(m3u8-parser 등)에 쓰는 부분만 선언한다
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
