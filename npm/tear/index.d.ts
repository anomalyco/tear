export interface PlatformInfo {
  readonly packageName: string;
  readonly os: "linux" | "darwin" | "win32";
  readonly cpu: "x64" | "arm64";
  readonly binaryRelativePath: "bin/tear" | "bin/tear.exe";
  readonly rustTarget: string;
}

export type PlatformKey =
  | "linux-x64"
  | "linux-arm64"
  | "darwin-arm64"
  | "darwin-x64"
  | "win32-x64"
  | "win32-arm64";

export declare const PLATFORMS: Readonly<Record<PlatformKey, Readonly<PlatformInfo>>>;

export interface ResolveTearBinaryOptions {
  readonly platform?: string;
  readonly arch?: string;
  readonly libc?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fromUrl?: string | URL;
}

export declare function platformPackageName(platform?: string, arch?: string): string | null;

export declare function resolveTearBinaryPath(opts?: ResolveTearBinaryOptions): string;
