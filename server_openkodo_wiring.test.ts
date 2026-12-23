/**
 * Contract #934 Step 1 — work/.env OpenKodo key fallback wiring.
 *
 * Verifies fallback discovery, lowercase `openkodo` alias normalisation into
 * `OPENKODO_API_KEY`, non-overriding behaviour and that the secret value is
 * never logged.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  applyOpenKodoEnvFallback,
  parseEnvValue,
} from './src/server/workEnvFallback.js';

describe('OpenKodo work/.env fallback (#934)', () => {
  it('reads OPENKODO_API_KEY from cwd/work/.env when the env is unset', () => {
    const env: NodeJS.ProcessEnv = {};
    const secret = 'ok_test_fallback_secret_value';
    const result = applyOpenKodoEnvFallback({
      env,
      cwd: '/tmp/project',
      homeDir: '/tmp/home',
      readFile: (file) => file === '/tmp/project/work/.env' ? `OPENKODO_API_KEY=${secret}\n` : null,
    });
    expect(result).toEqual({ loaded: true, source: '/tmp/project/work/.env' });
    expect(env.OPENKODO_API_KEY).toBe(secret);
  });

  it('accepts the lowercase openkodo alias (including export + quotes)', () => {
    const env: NodeJS.ProcessEnv = { OPENKODO_API_KEY: '' };
    const secret = 'ok_lowercase_alias_secret';
    const result = applyOpenKodoEnvFallback({
      env,
      cwd: '/tmp/project',
      homeDir: '/tmp/home',
      readFile: (file) => file === '/tmp/home/work/.env' ? `export openkodo = "${secret}"\n` : null,
    });
    expect(result.loaded).toBe(true);
    expect(result.source).toBe('/tmp/home/work/.env');
    expect(env.OPENKODO_API_KEY).toBe(secret);
  });

  it('falls back to $HOME/src/work/.env where the key actually lives', () => {
    const env: NodeJS.ProcessEnv = {};
    const result = applyOpenKodoEnvFallback({
      env,
      cwd: '/elsewhere/repo',
      homeDir: '/home/agentuser',
      readFile: (file) => file === '/home/agentuser/src/work/.env' ? 'openkodo=home_src_secret\n' : null,
    });
    expect(result).toEqual({ loaded: true, source: '/home/agentuser/src/work/.env' });
    expect(env.OPENKODO_API_KEY).toBe('home_src_secret');
  });

  it('finds work/.env in a parent directory (repo checked out at <base>/<area>)', () => {
    const env: NodeJS.ProcessEnv = {};
    const result = applyOpenKodoEnvFallback({
      env,
      cwd: '/home/agentuser/.fleet/runtime-ht',
      homeDir: '/home/agentuser',
      readFile: (file) => file === '/home/agentuser/.fleet/work/.env' ? 'openkodo=parent_secret\n' : null,
    });
    expect(result).toEqual({ loaded: true, source: '/home/agentuser/.fleet/work/.env' });
    expect(env.OPENKODO_API_KEY).toBe('parent_secret');
  });

  it('prefers cwd/work/.env over a parent work/.env', () => {
    const env: NodeJS.ProcessEnv = {};
    const result = applyOpenKodoEnvFallback({
      env,
      cwd: '/base/area',
      homeDir: '/home',
      readFile: (file) => (file === '/base/area/work/.env' || file === '/base/work/.env'
        ? `openkodo=${file === '/base/area/work/.env' ? 'cwd_secret' : 'parent_secret'}\n`
        : null),
    });
    expect(result.source).toBe('/base/area/work/.env');
    expect(env.OPENKODO_API_KEY).toBe('cwd_secret');
  });

  it('never overrides an existing OPENKODO_API_KEY', () => {
    const env: NodeJS.ProcessEnv = { OPENKODO_API_KEY: 'already_set' };
    const called: string[] = [];
    const result = applyOpenKodoEnvFallback({
      env,
      cwd: '/tmp/project',
      homeDir: '/tmp/home',
      readFile: (file) => {
        called.push(file);
        return 'openkodo=should_not_load\n';
      },
    });
    expect(result).toEqual({ loaded: false, source: null });
    expect(env.OPENKODO_API_KEY).toBe('already_set');
    expect(called).toEqual([]);
  });

  it('never logs the secret value', () => {
    const secret = 'ok_never_log_this_value';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env: NodeJS.ProcessEnv = {};
    try {
      applyOpenKodoEnvFallback({
        env,
        cwd: '/tmp/project',
        homeDir: '/tmp/home',
        readFile: (file) => file === '/tmp/project/work/.env' ? `openkodo=${secret}\n` : null,
      });
      const output = [
        ...logSpy.mock.calls,
        ...warnSpy.mock.calls,
        ...errorSpy.mock.calls,
      ].flat().map(String).join('\n');
      expect(output).not.toContain(secret);
      expect(output).toBe('');
      expect(env.OPENKODO_API_KEY).toBe(secret);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('parses inline comments and ignores unrelated keys', () => {
    expect(parseEnvValue('OTHER=1\nOPENKODO_API_KEY=abc123 # local\n')).toBe('abc123');
    expect(parseEnvValue('OTHER=1\n')).toBeNull();
  });
});
