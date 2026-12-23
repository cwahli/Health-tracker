import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Contract #934 — safe non-overriding fallback for the Local/Dev live server.
 *
 * `dotenv.config()` loads the app's own `.env` first. On this host the OpenKodo
 * credential lives in `work/.env` (variable `openkodo`), so after dotenv runs
 * we look there only when `OPENKODO_API_KEY` is still empty. Values are NEVER
 * logged, echoed or returned by any API here.
 */
const OPENKODO_KEYS = ['OPENKODO_API_KEY', 'openkodo'] as const;

function stripQuotes(value: string): string {
  const v = value.trim();
  if (
    (v.startsWith('"') && v.endsWith('"'))
    || (v.startsWith("'") && v.endsWith("'"))
  ) {
    return v.slice(1, -1);
  }
  return v;
}

/** Parse one assignment from dotenv-style text. Returns null when absent/empty. */
export function parseEnvValue(text: string, keys: readonly string[] = OPENKODO_KEYS): string | null {
  if (!text) return null;
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^\\s*(?:export\\s+)?${escaped}\\s*=\\s*(.*)$`, 'm');
    const m = String(text).match(re);
    if (!m) continue;
    let value = stripQuotes(m[1] || '');
    // Unquoted values may carry an inline comment; quoted values can contain #.
    const raw = (m[1] || '').trim();
    if (!raw.startsWith('"') && !raw.startsWith("'")) {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (value) return value;
  }
  return null;
}

export interface OpenKodoFallbackOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  readFile?: (file: string) => string | null;
}

export interface OpenKodoFallbackResult {
  loaded: boolean;
  /** Path that supplied the key, or null. Never the key itself. */
  source: string | null;
}

function defaultReadFile(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Load `work/.env` only when `OPENKODO_API_KEY` is still unset. Never
 * overrides an existing value and never logs the secret.
 */
export function applyOpenKodoEnvFallback(options: OpenKodoFallbackOptions = {}): OpenKodoFallbackResult {
  const env = options.env || process.env;
  const existing = String(env.OPENKODO_API_KEY || '').trim();
  if (existing) return { loaded: false, source: null };

  const cwd = options.cwd || process.cwd();
  const home = options.homeDir || os.homedir();
  // cwd first, then every parent directory's work/.env (a repo checked out at
  // <base>/<area> finds <base>/work/.env), then $HOME/work/.env as a last
  // resort when cwd is outside the home tree.
  const candidates: string[] = [];
  let dir = path.resolve(cwd);
  while (true) {
    candidates.push(path.join(dir, 'work/.env'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(path.resolve(home, 'work/.env'));
  // On this host the credential actually lives in ~/src/work/.env.
  candidates.push(path.resolve(home, 'src/work/.env'));
  const read = options.readFile || defaultReadFile;
  const seen = new Set<string>();
  for (const file of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    const text = read(file);
    if (!text) continue;
    const key = parseEnvValue(text, OPENKODO_KEYS);
    if (!key) continue;
    env.OPENKODO_API_KEY = key;
    return { loaded: true, source: file };
  }
  return { loaded: false, source: null };
}
