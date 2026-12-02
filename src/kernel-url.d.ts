declare module "virtual:desktop-kernel" {
  const url: string;
  export default url;
}

declare module "@niivue/niimath/niimath.js" {
  /** niimath's Emscripten module (MODULARIZE): what the Modules shell's worker uses of it. */
  export interface NiimathModule {
    callMain(args: string[]): number;
    FS_createDataFile(parent: string, name: string, data: Uint8Array, canRead: boolean, canWrite: boolean): void;
    FS_readFile(path: string): Uint8Array;
    FS_unlink(path: string): void;
  }
  export default function createNiimath(overrides?: Record<string, unknown>): Promise<NiimathModule>;
}
