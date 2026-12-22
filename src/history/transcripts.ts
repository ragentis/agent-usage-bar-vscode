import { createReadStream, type Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline, type Transform } from "node:stream";
import * as zlib from "node:zlib";

/**
 * Provider transcripts are read for their recorded numbers only. Each line goes to the provider's
 * handler, which extracts a sample or a token count; no message content is kept or shown.
 */

/**
 * Directory depth is bounded because a transcript tree is shallow by construction, and the file
 * count because a scan runs on a filesystem event.
 */
const MAX_DEPTH = 8;
const MAX_FILES = 20_000;

async function directories(
  root: string,
  depth: number,
  found: string[],
  suffixes: readonly string[],
): Promise<void> {
  if (depth > MAX_DEPTH || found.length >= MAX_FILES) {
    return;
  }
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    // A directory that cannot be listed is not an error worth surfacing; history is best effort.
    return;
  }
  const nested: Promise<void>[] = [];
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      nested.push(directories(entryPath, depth + 1, found, suffixes));
    } else if (entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix))) {
      found.push(entryPath);
    }
  }
  await Promise.all(nested);
}

/** Every file under `root` whose name ends with one of `suffixes`, within the bounds of a scan. */
export async function transcriptFiles(
  root: string,
  suffixes: readonly string[],
): Promise<string[]> {
  const found: string[] = [];
  await directories(root, 0, found, suffixes);
  return found;
}

function hasZstd(module: object): module is { createZstdDecompress: () => Transform } {
  return "createZstdDecompress" in module && typeof module.createZstdDecompress === "function";
}

/** Node decompresses zstd from 22.15, and the bundle targets Node 20, so it is looked up when used. */
function zstdDecompressor(): Transform | null {
  return hasZstd(zlib) ? zlib.createZstdDecompress() : null;
}

/** Codex compresses a session's log with zstd once the session ends. */
export function canReadZstd(): boolean {
  return zstdDecompressor() !== null;
}

/**
 * Modification time is the only reliable filter. A resumed session appends to its original file,
 * so neither the file name nor Codex's dated folders tell which days a file holds. A file with a
 * day's records cannot have been last written before that day.
 */
async function changedSince(files: readonly string[], since: number): Promise<string[]> {
  const modified = await Promise.all(
    files.map((file) =>
      fs.stat(file).then(
        (stats) => stats.mtimeMs,
        // A file removed between listing and checking is skipped.
        () => 0,
      ),
    ),
  );
  return files.filter((_, index) => (modified[index] ?? 0) >= since);
}

function fileText(file: string): AsyncIterable<string> {
  const decompress = file.endsWith(".zst") ? zstdDecompressor() : null;
  if (!decompress) {
    return createReadStream(file, "utf8") as AsyncIterable<string>;
  }
  // Unlike a bare pipe, a pipeline closes the file when reading stops early or fails.
  return pipeline(createReadStream(file), decompress, () => {}).setEncoding(
    "utf8",
  ) as AsyncIterable<string>;
}

/**
 * Streamed because one long session's transcript reaches tens of megabytes, and the session being
 * written is read again by every scan. `readline` is not used: it also breaks lines at `\r` and
 * U+2028, which are valid inside a JSON string. A file ending in `.zst` is decompressed. Reading
 * stops when `onLine` returns false.
 */
export async function forEachFileLine(
  file: string,
  onLine: (line: string) => boolean | void,
): Promise<void> {
  let rest = "";
  for await (const chunk of fileText(file)) {
    const end = chunk.lastIndexOf("\n");
    if (end === -1) {
      rest += chunk;
      continue;
    }
    for (const line of (rest + chunk.slice(0, end)).split("\n")) {
      if (line && onLine(line) === false) {
        return;
      }
    }
    rest = chunk.slice(end + 1);
  }
  if (rest) {
    onLine(rest);
  }
}

export async function forEachTranscriptLine(
  root: string,
  since: number,
  onLine: (line: string) => void,
): Promise<void> {
  const found = await transcriptFiles(root, [".jsonl"]);
  for (const file of await changedSince(found, since)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- reading the tree in parallel would hold a stream open per session
      await forEachFileLine(file, onLine);
    } catch {
      // Session files are rewritten and removed while this runs; skip whatever went away.
    }
  }
}
