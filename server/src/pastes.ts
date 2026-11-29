import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PASTES_DIR } from './claudeFiles.js';

/**
 * Pictures pasted into a prompt, written where an agent can `Read` them — see
 * `PASTES_DIR` for why there and what lets it. The prompt names the path; this
 * process never hands the bytes to an agent itself.
 */

/** What the model reads, and so all this writes. The browser converts the rest. */
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export const PASTE_TYPES = Object.keys(EXTENSIONS);
export const PASTE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Kept a week, long enough for any turn to read what it was given. A paste gone
 * by then is a normal state, like a pruned transcript, and the agent says so.
 */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** Writes the picture and answers the absolute path the prompt will name. */
export function savePaste(type: string, data: Buffer): string {
  const ext = EXTENSIONS[type];
  if (!ext) throw new Error('only png, jpeg, gif and webp images can be pasted');
  mkdirSync(PASTES_DIR, { recursive: true });
  prune(Date.now());
  const path = join(PASTES_DIR, `${randomUUID()}.${ext}`);
  writeFileSync(path, data);
  return path;
}

/** Best-effort, on each paste: there is no timer to cancel and nothing to own at shutdown. */
function prune(now: number): void {
  try {
    for (const name of readdirSync(PASTES_DIR)) {
      const path = join(PASTES_DIR, name);
      if (now - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true });
    }
  } catch { /* a paste that outlives its week costs disk, never the paste */ }
}
