import path from "node:path";

/**
 * The test file's identity spelling (§7.1.1): forward slashes, relative to the run's working
 * directory when it is under it, otherwise the file name alone (so a token never embeds a
 * machine-specific absolute path).
 */
export function normalizeIdentityFile(file: string): string {
  let out = file.replace(/\\/g, "/");
  if (path.isAbsolute(file)) {
    const rel = path.relative(process.cwd(), file).replace(/\\/g, "/");
    out = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : path.basename(file);
  }
  while (out.startsWith("./")) out = out.slice(2);
  return out;
}