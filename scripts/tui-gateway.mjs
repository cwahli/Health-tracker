#!/usr/bin/env node
/**
 * TUI gateway — the only door to a public terminal.
 *
 * A ttyd PTY on the public internet is a shell on this box. So the terminal is
 * never published directly: this gateway sits in front of it on its own
 * hostname and admits exactly one thing — a Telegram Mini App `initData` string
 * that this bot's own token signed.
 *
 * The check, in the order Telegram documents it:
 *   secret_key = HMAC_SHA256(key="WebAppData", data=<bot token>)
 *   data_check_string = the query minus `hash`, sorted, `k=v` joined by "\n"
 *   expected  = HMAC_SHA256(key=secret_key, data=data_check_string) hex
 * and the comparison is constant-time, because a byte-at-a-time compare on an
 * HMAC is a compare an attacker can walk.
 *
 * `auth_date` is refused when it is older than MAX_AGE or more than SKEW in the
 * future, so a captured initData cannot be replayed tomorrow and a
 * clock-skewed phone is not punished.
 *
 * A successful check returns a short-lived session token bound to
 * (bot, chat). Later sockets carry only that token — never the raw initData,
 * which is never logged.
 *
 * Env:
 *   TUI_GATEWAY_PORT      default 8897
 *   TUI_GATEWAY_BIND      default 127.0.0.1 (Caddy fronts it; never 0.0.0.0)
 *   TUI_TTYD_URL          default http://127.0.0.1:8896 (vm's ttyd)
 *   TUI_TTYD_URL_<BOT>    per-bot override, e.g. TUI_TTYD_URL_VM2 for the vm2 ttyd
 *   TUI_GATEWAY_SECRET    server secret for signing session tokens
 *   TUI_BOT_TOKEN_<id>    the Telegram bot token per bot id
 *   TUI_SESSION_TTL_SEC   default 900
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, URL } from 'node:url';
import { tmuxNameFor } from './tui-bot-plumbing.mjs';
import { collectTmuxSessions, listTmuxNames, collectUnattributedMem, collectBareSessionMem } from './lib/tmux-session-mem.mjs';
import { collectActivity, readActivityInputs } from './lib/activity-hub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

// `__Host-` is a browser-enforced prefix: the cookie is only accepted with
// Secure, Path=/ and no Domain, so it cannot be read by a sibling subdomain or
// sent over plaintext. All three hold here.
export const COOKIE_NAME = '__Host-tui_session';
export const MAX_AGE_SEC = 5 * 60;
export const SKEW_SEC = 60;

/**
 * Validate a Mini App `initData` query string against one bot token.
 * Returns { ok, reason, user, chatId, authDate }. Never throws.
 */
export function validateInitData(initData, botToken, { now = Date.now(), maxAgeSec = MAX_AGE_SEC, skewSec = SKEW_SEC } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!initData || !botToken) return fail('missing initData or bot token');

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return fail('no hash in initData');

  const pairs = [];
  const pairsWithSig = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    pairsWithSig.push(`${k}=${v}`);
    if (k === 'signature') continue;
    pairs.push(`${k}=${v}`);
  }
  // Telegram requires the key=value pairs sorted by key.
  pairs.sort();
  pairsWithSig.sort();

  // secret_key = HMAC_SHA256("WebAppData", bot_token)
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hmac = (dcs) => crypto.createHmac('sha256', secretKey).update(dcs).digest('hex');

  // Current Telegram clients sign the check string WITH the signature field
  // included (only `hash` is excluded); older data has no signature field, so
  // both shapes are accepted and neither client generation breaks.
  const b = Buffer.from(hash, 'hex');
  const match = (dcs) => {
    const a = Buffer.from(hmac(dcs), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  if (!match(pairs.join('\n')) && !match(pairsWithSig.join('\n'))) return fail('hash mismatch');

  const authDate = Number(params.get('auth_date') || 0);
  if (!Number.isFinite(authDate) || authDate <= 0) return fail('no auth_date');
  const ageSec = (now / 1000) - authDate;
  if (ageSec > maxAgeSec) return fail(`initData is ${Math.round(ageSec)}s old (max ${maxAgeSec}s)`);
  if (ageSec < -skewSec) return fail(`auth_date is ${Math.round(-ageSec)}s in the future`);

  let user = null;
  try {
    user = params.get('user') ? JSON.parse(params.get('user')) : null;
  } catch {
    return fail('user is not JSON');
  }
  if (!user || !user.id) return fail('no user in initData');

  // Bind to the CHAT when Telegram sends one, and to the user otherwise (a
  // private Mini App has no `chat` field). The distinction matters: in a group
  // the same person in two chats must not get the same session, and two people
  // in one chat must not either. An earlier version always used user.id while
  // calling it a chat binding, so the name promised an isolation it did not have.
  let chat = null;
  try {
    chat = params.get('chat') ? JSON.parse(params.get('chat')) : null;
  } catch {
    return fail('chat is not JSON');
  }
  const chatId = String(chat?.id ?? user.id);
  const boundBy = chat?.id ? 'chat' : 'user';
  return { ok: true, reason: '', user, chat, chatId, boundBy, authDate, queryId: params.get('query_id') || '' };
}

/** Sign a session token bound to (botId, chatId). */
export function issueToken({ botId, chatId, secret, ttlSec = 900, now = Date.now(), issuedAt = 0 }) {
  const exp = now + ttlSec * 1000;
  // `iat` is when the SESSION began, carried forward unchanged across every
  // renewal. Without it a sliding session has no cliff: each renewal would mint
  // a fresh expiry, so a page that keeps re-fetching ./token could renew
  // forever. It rides in the signed body rather than a second signature.
  const iat = Number(issuedAt) > 0 ? Number(issuedAt) : now;
  const nonce = crypto.randomBytes(9).toString('base64url');
  const body = `${botId}|${chatId}|${exp}|${iat}|${nonce}`;
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${Buffer.from(body).toString('base64url')}.${mac}`;
}

/** Verify a session token: signature, then expiry. Returns the binding. */
export function verifyToken(token, secret, { now = Date.now(), renewGraceSec = 0, maxAgeSec = 0 } = {}) {
  const bad = { ok: false, reason: 'bad token' };
  if (!token || !secret || typeof token !== 'string') return bad;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return bad;
  let body;
  try {
    body = Buffer.from(token.slice(0, dot), 'base64url').toString('utf8');
  } catch {
    return bad;
  }
  const mac = token.slice(dot + 1);
  const expect = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(expect);
  const b = Buffer.from(mac);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return bad;
  // The body is `botId|chatId|exp|iat|nonce`. A token minted before `iat`
  // existed carries no issue time; it verifies and renews exactly as it did
  // until it expires, and `iat: 0` tells the caller there is no session start
  // to bound.
  const parts = body.split('|');
  const [botId, chatId, exp] = parts;
  const iat = Number(parts[3]) || 0;
  if (!botId || !chatId || !Number(exp)) return bad;
  // The absolute cliff. `renewGraceSec` bounds one token's slide past its own
  // expiry; `maxAgeSec` bounds the SESSION however many times it renews, so the
  // cliff cannot be reset by renewing. Refused even for a live token.
  if (maxAgeSec > 0 && iat > 0 && now - iat > maxAgeSec * 1000) {
    return { ok: false, reason: 'session expired' };
  }
  if (Number(exp) <= now) {
    // RENEWAL, NOT RE-ADMISSION. A correctly-signed token that is past its
    // expiry is normally refused, and stays refused everywhere except the one
    // endpoint that mints a replacement. It is never treated as a live
    // credential, and the grace is bounded, so an abandoned page still dies.
    //
    // Without this a session cannot outlive its own token. The terminal page
    // stays open for hours and the 900s token does not, and the page's only
    // recovery — the reconnect retry — re-presents the same dead token, so the
    // loop can never terminate. That is the "Press ⏎ to Reconnect" the operator
    // reported on 2026-10-05.
    const graceSec = Number(renewGraceSec) > 0 ? Number(renewGraceSec) : 0;
    if (graceSec > 0 && now - Number(exp) <= graceSec * 1000) {
      return { ok: true, renew: true, botId, chatId, exp: Number(exp), iat };
    }
    return { ok: false, reason: 'token expired' };
  }
  return { ok: true, botId, chatId, exp: Number(exp), iat };
}

/** Escape text interpolated into the refusal page. */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Which bot token to check against, given the bot ids this gateway serves. */
export function tokenFor(botId, env = process.env) {
  const direct = String(env[`TUI_BOT_TOKEN_${String(botId).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] || '').trim();
  if (direct) return direct;
  return String(env.TUI_BOT_TOKEN || '').trim();
}

/** Bot ids with a configured token, for refusal logs. Names only — never values. */
export function configuredTokenBots(env = process.env) {
  return Object.keys(env)
    .filter((k) => k.startsWith('TUI_BOT_TOKEN_') && String(env[k] || '').trim())
    .map((k) => k.slice('TUI_BOT_TOKEN_'.length).toLowerCase())
    .sort();
}

/**
 * Non-secret shape of an initData string, for refusal logs. Keys, the user id,
 * auth_date and length — never values, never the hash. A "hash mismatch" with
 * sane keys means Telegram signed with a key we don't hold (wrong bot);
 * mangled keys (double-encoding, truncation) point at the transport instead.
 */
export function describeInitData(initData) {
  try {
    const params = new URLSearchParams(initData || '');
    const keys = [...new Set(params.keys())].sort();
    const authDate = params.get('auth_date') || 'none';
    let userId = 'none';
    const u = params.get('user');
    if (u) {
      try {
        userId = String(JSON.parse(u).id ?? 'unparsed');
      } catch {
        userId = 'unparsed';
      }
    }
    return `keys=[${keys.join(',')}] user=${userId} auth_date=${authDate} len=${String(initData || '').length}`;
  } catch {
    return 'initData unparseable';
  }
}

/**
 * The forge door, expressed against THIS gateway's token set.
 *
 * `bot-forge-server.mjs` has its own initData check, but it reads the registry's
 * `<ID>_BOT_TOKEN` while the gateway holds `TUI_BOT_TOKEN_<ID>` — the names
 * `sync-bot-tokens` actually writes for the doors. Same HMAC, same
 * `validateInitData`; this is the gateway's one door applied to the forge POST,
 * not a second check with its own rules.
 */
export function authorizeForgeAtGateway({ initData = '', env = process.env, now = Date.now() } = {}) {
  if (!initData) {
    return { ok: false, status: 401, reason: 'no initData — open the forge from the /forge button in Telegram' };
  }
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith('TUI_BOT_TOKEN_')) continue;
    const token = String(raw || '').trim();
    if (!token) continue;
    const verdict = validateInitData(initData, token, { now });
    if (verdict.ok) {
      return { ok: true, via: `initData:${key.slice('TUI_BOT_TOKEN_'.length).toLowerCase()}`, chatId: verdict.chatId };
    }
  }
  return { ok: false, status: 401, reason: 'initData did not verify against any bot token this gateway holds (stale, forged, or from a bot this host does not serve)' };
}

/**
 * Which ttyd serves a bot, and under which gateway path.
 *
 * Two bots share this box, and each has its own sessions map, so each gets its
 * own ttyd: the attach script reads one bot's sessions.json, and pointing two
 * bots at one ttyd would attach every vm2 chat to a vm conversation. The paths
 * mirror ttyd's own base-paths (`--base-path /tty` serves page + socket under
 * `/tty/`), so the client's relative links keep working through the gateway.
 */
export const TTYD_ROUTES = {
  '/tty/': { bot: 'vm', base: '/tty/' },
  '/tty': { bot: 'vm', base: '/tty/' },
  '/tty2/': { bot: 'vm2', base: '/tty2/' },
  '/tty2': { bot: 'vm2', base: '/tty2/' },
};

/**
 * The socket AuthToken, one per bot. The ttyd page fetches `./token`
 * (relative to the served page, so it lands here through Caddy) and puts it
 * in the socket init message; ttyd kills a socket whose token is missing or
 * wrong (POLICY_VIOLATION, and silently when the key is absent) — without
 * this route every open died seconds later on the reconnect prompt. Same
 * admission as the page; the body matches ttyd's own /token endpoint.
 */
export const TOKEN_ROUTES = {
  '/tty/token': 'vm',
  '/tty2/token': 'vm2',
};

/**
 * The route table for a deployment: the two built-in bots plus any bot the
 * operator registered with `TUI_ROUTE_<BOT>_PATH=/ttyx/`.
 *
 * The built-ins are the bots this gateway has always served (vm, vm2). The
 * extension exists because a third agent — the standalone Grok TG router — now
 * opens the same Mini App door, and it needs its own ttyd (its attach script
 * reads its own per-chat session map). Hardcoding a third path here would be
 * the same mistake as the router forking its own command list: the deployment
 * shape belongs in the deployment's env, not in the gateway's source.
 *
 * Values are refused unless they are a plain path, so an env typo cannot make
 * the gateway proxy somewhere unexpected.
 */
export function ttydRoutes(env = process.env) {
  const routes = { ...TTYD_ROUTES };
  for (const [key, value] of Object.entries(env || {})) {
    const m = /^TUI_ROUTE_([A-Z0-9_]+)_PATH$/.exec(key);
    if (!m) continue;
    const path = String(value || '').trim();
    if (!/^\/[A-Za-z0-9._/-]*$/.test(path) || path === '/') continue;
    const bot = m[1].toLowerCase();
    const base = path.endsWith('/') ? path : `${path}/`;
    routes[base] = { bot, base };
    routes[base.replace(/\/$/, '')] = { bot, base };
  }
  return routes;
}

/**
 * The socket AuthToken routes for a deployment, derived from `ttydRoutes` so
 * the page route and its token route can never drift apart (they were two
 * hand-kept maps before, which is exactly how the second bot's token path gets
 * forgotten when a third bot is added).
 */
export function tokenRoutes(env = process.env) {
  const out = { ...TOKEN_ROUTES };
  for (const [path, route] of Object.entries(ttydRoutes(env))) {
    if (!path.endsWith('/')) continue;
    out[`${path}token`] = route.bot;
  }
  return out;
}

/** The ttyd upstream for a bot. Per-bot URL wins; the shared one is the fallback. */
export function ttydFor(botId, env = process.env) {
  const direct = env[`TUI_TTYD_URL_${String(botId).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
  if (direct) return direct;
  return env.TUI_TTYD_URL || 'http://127.0.0.1:8896';
}

/** Where the landing page sends a bot after the exchange. */
export function ttydPathFor(botId, env = process.env) {
  for (const [path, route] of Object.entries(ttydRoutes(env))) {
    if (route.bot === botId && path.endsWith('/')) return path;
  }
  return '/tty/';
}

/** Upstream Health Tracker app server that serves the built bug board page
 *  (/bugs.html) and the /api + /assets it needs. Same host the site runs on. */
export function boardUpstream(env = process.env) {
  return String(env.BUG_BOARD_UPSTREAM || 'http://127.0.0.1:3000').replace(/\/+$/, '');
}

/**
 * opencode web UI upstream (split solution, plan/WEBUI_MIGRATION.md). The web
 * UI is a same-origin SPA — page, assets, API and SSE all live under one
 * host — so the gateway fronts the whole host and proxies everything past the
 * Telegram door, the ttyd shape with an HTTP Basic credential (serve's own
 * auth) substituted per request so the browser never holds it.
 */
export function webUiUpstream(env = process.env) {
  return String(env.OPENCODE_WEB_UPSTREAM || 'http://127.0.0.1:4096').replace(/\/+$/, '');
}

/**
 * Static paths served without the Telegram door. These are build output and
 * PWA plumbing — identical for every user, no session data — and the flows
 * that fetch them cannot present a credential: the HTML parser fires bundle
 * and stylesheet requests before any script runs, and the service worker
 * install/update runs outside every page patch. Gating them bought obscurity
 * at the price of a unloadable app on cookie-swallowing WebViews. Everything
 * else on the host — the HTML shell, /api/*, SSE — keeps the full door, and
 * serve's own Basic credential is still injected upstream, so the browser
 * never holds it. Explicit list only: no extension sniffing that could ever
 * match a data route (WHATWG URL pathname matching, dot-segments already
 * normalized, so /_assets/../api/x resolves to /api/x and stays gated).
 */
export function isWebStatic(pathname) {
  const p = String(pathname || '');
  if (p === '/sw.js' || p === '/site.webmanifest' || p === '/favicon.ico') return true;
  return p.startsWith('/_assets/') || p.startsWith('/icons/');
}

/** Host header the web UI is served on; requests there take the web branch. */
export function webUiHost(env = process.env) {
  return String(env.OPENCODE_WEB_HOST || 'web.health-tracker.co.uk').trim().toLowerCase();
}

/**
 * Every host that takes the web branch, with its own serve upstream and
 * credential. The legacy single host stays first (bookmarks and the picker
 * keep working); the VPS4 lane is the same box's serve under its own name.
 * VPS2 was retired 2026-12-27, so its web lane and env overrides are gone.
 * First route wins on a duplicate host. `passwordFallbackEnv` lets the VPS4
 * lane share the legacy credential until it gets its own env var.
 */
export function webUiRoutes(env = process.env) {
  const norm = (v) => String(v || '').trim().toLowerCase();
  const up = (v, dflt) => String(v || dflt).trim().replace(/\/+$/, '');
  const lanes = [
    { lane: 'default', host: webUiHost(env), upstream: webUiUpstream(env), passwordEnv: 'OPENCODE_WEB_PASSWORD' },
    {
      lane: 'vps4',
      host: norm(env.OPENCODE_WEB_VPS4_HOST) || 'web4.health-tracker.co.uk',
      upstream: up(env.OPENCODE_WEB_VPS4_UPSTREAM, 'http://127.0.0.1:4096'),
      passwordEnv: 'OPENCODE_WEB_VPS4_PASSWORD',
      passwordFallbackEnv: 'OPENCODE_WEB_PASSWORD',
    },
  ];
  const seen = new Set();
  return lanes.filter((r) => {
    if (!r.host || seen.has(r.host)) return false;
    seen.add(r.host);
    return true;
  });
}

/** Route for a bare hostname (port stripped, case-insensitive), or null. */
export function webUiRouteForHost(hostname, env = process.env) {
  const host = String(hostname || '').split(':')[0].trim().toLowerCase();
  if (!host) return null;
  return webUiRoutes(env).find((r) => r.host === host) || null;
}

function requestHost(req) {
  const raw = req?.headers?.host || req?.headers?.[':authority'] || '';
  return String(raw).split(':')[0].trim().toLowerCase();
}

/** The web route this request's Host selects, or null. */
export function webUiRouteForReq(req, env = process.env) {
  return webUiRouteForHost(requestHost(req), env);
}

/** Proxy options (upstream + serve credential) for a webbed request. */
export function webProxyOptions(req, env = process.env) {
  const route = webUiRouteForReq(req, env);
  if (!route) return {};
  return { upstream: route.upstream, auth: webUiAuthHeaderForRoute(route, env) };
}

/** Public origin of the opencode web UI for browsers (same default as the
 * mini-app registry's `web` entry). The picker opens this for bare VM
 * sessions; the per-request gateway token is appended by the client. */
export function webPublicUrl(env = process.env) {
  const raw = String(env.OPENCODE_WEB_URL || '').trim().replace(/\/+$/, '');
  if (raw) return raw;
  return `https://${webUiHost(env)}`;
}

/** Bot id of the shared VM session viewer (one TUI pane re-pointed per View). */
export const VMSESSION_BOT = 'vmsession';

/** Where POST /api/ttys/view records the viewer's attach target.
 * VMSESSION_TARGET_FILE is a test seam only; prod uses the bot-host state dir. */
export function viewerTargetFile(env = process.env) {
  const override = String(env.VMSESSION_TARGET_FILE || '').trim();
  if (override) return override;
  const home = String(env.HOME || os.homedir() || '/home/ubuntu');
  return path.join(home, '.local', 'state', 'bot-host', 'vmsession', 'target.json');
}

export function isWebUiHost(req, env = process.env) {
  return webUiRouteForReq(req, env) !== null;
}

/** Basic credential for serve, composed here so only the header crosses. */
export function webUiAuthHeader(env = process.env) {
  const pw = String(env.OPENCODE_WEB_PASSWORD || '').trim();
  if (!pw) return '';
  return `Basic ${Buffer.from(`opencode:${pw}`).toString('base64')}`;
}

/** Basic credential for one lane's serve (its own password env, else the
 * lane's fallback env). Empty means no credential — proxyWebUi 503s. */
export function webUiAuthHeaderForRoute(route, env = process.env) {
  if (!route) return '';
  const pw = String(env[route.passwordEnv] || '').trim()
    || (route.passwordFallbackEnv ? String(env[route.passwordFallbackEnv] || '').trim() : '');
  if (!pw) return '';
  return `Basic ${Buffer.from(`opencode:${pw}`).toString('base64')}`;
}

/**
 * Upstream bag-audit app (standalone `:8892` on the same box). The app keeps
 * its own `?k=` / cookie / `/api/tgauth` posture untouched — this gateway
 * only decides who reaches it, behind the shared Telegram door.
 */
export function tgtgUpstream(env = process.env) {
  return String(env.TGTG_UPSTREAM || 'http://127.0.0.1:8892').replace(/\/+$/, '');
}

/** Host header the bag app is served on; requests there take the tgtg branch. */
export function tgtgHost(env = process.env) {
  return String(env.TGTG_HOST || 'tgtg.health-tracker.co.uk').trim().toLowerCase();
}

export function isTgtgHost(req, env = process.env) {
  const raw = req?.headers?.host || req?.headers?.[':authority'] || '';
  const host = String(raw).split(':')[0].trim().toLowerCase();
  return host !== '' && host === tgtgHost(env);
}

/**
 * Upstream agenda webapp (standalone `:8895` on the same box: tax calendar,
 * agenda, hostel scout). Same whole-host pattern as the bag app — its
 * `/api/*` paths are absolute. The app has no auth of its own (loopback
 * only), so the shared door is its only public gate: nothing on this host
 * serves anonymously.
 */
export function agendaUpstream(env = process.env) {
  return String(env.AGENDA_UPSTREAM || 'http://127.0.0.1:8895').replace(/\/+$/, '');
}

/** Host header the agenda app is served on; requests there take its branch. */
export function agendaHost(env = process.env) {
  return String(env.AGENDA_HOST || 'agenda.health-tracker.co.uk').trim().toLowerCase();
}

export function isAgendaHost(req, env = process.env) {
  const raw = req?.headers?.host || req?.headers?.[':authority'] || '';
  const host = String(raw).split(':')[0].trim().toLowerCase();
  return host !== '' && host === agendaHost(env);
}

/**
 * Cold-start page for the bug board mini app (packet bug-board-miniapp,
 * Node 5). Same shape as BOOTSTRAP: Telegram hands initData to the page, the
 * page puts it in the query, the server exchanges it — the HMAC never runs
 * in the browser.
 */
const BOOTSTRAP_BUGS = [
  '<!doctype html>',
  '<html lang="en"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>Bug queue</title>',
  '<script src="https://telegram.org/js/telegram-web-app.js"></script>',
  '<style>html,body{margin:0;height:100%;background:#0b1220;color:#f8fafc;',
  'font:14px system-ui;display:flex;align-items:center;justify-content:center;',
  'text-align:center;padding:24px}</style>',
  '</head><body><div id="m">opening the bug board\u2026</div>',
  '<script>',
  '(function () {',
  '  var m = document.getElementById("m");',
  '  var attempts = 0;',
  '  function tryProceed() {',
  '    attempts++;',
  '    var bot = (typeof location !== "undefined" && location.search && new URLSearchParams(location.search).get("bot")) || "bug_ticket";',
  '    var initData = "";',
  '    if (typeof Telegram !== "undefined" && Telegram && Telegram.WebApp) {',
  '      if (Telegram.WebApp.ready) Telegram.WebApp.ready();',
  '      if (Telegram.WebApp.expand) Telegram.WebApp.expand();',
  '      if (Telegram.WebApp.initData) initData = Telegram.WebApp.initData;',
  '    }',
  '    if (!initData && typeof window !== "undefined" && window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData) {',
  '      initData = window.Telegram.WebApp.initData;',
  '    }',
  '    if (!initData && typeof location !== "undefined" && location.hash) {',
  '      try {',
  '        var hp = new URLSearchParams(location.hash.replace(/^#/, ""));',
  '        initData = hp.get("tgWebAppData") || "";',
  '      } catch (e) {}',
  '    }',
  '    if (initData) {',
  '      if (typeof location !== "undefined" && location.replace) {',
  '        location.replace("/bugs/?bot=" + encodeURIComponent(bot) + "&initData=" + encodeURIComponent(initData));',
  '      }',
  '      return;',
  '    }',
  '    if (attempts < 20 && typeof setTimeout !== "undefined") {',
  '      setTimeout(tryProceed, 100);',
  '      return;',
  '    }',
    // A real browser has no Telegram initData and never will: forward it to
    // the ungated login entry instead of stranding it on a Telegram-only
    // refusal. No ?bot= is forwarded on purpose: the shell defaults Firebase
    // sessions to bot 'web', and a stale bot=vm would poison that (terminal
    // door + bag injection both key on the token's own bot).
    '    if (typeof location !== "undefined" && location.replace) {',
    '      location.replace("/app/login?tab=" + encodeURIComponent("bugs"));',
    '      return;',
    '    }',
  '    if (m) m.textContent = "no initData \u2014 open this from the /bugs button in Telegram";',
  '  }',
  '  tryProceed();',
  '})();',
  '</script></body></html>',
].join("\n");

/**
 * Cold-start page for the meta shell (META-1 P4). Same exchange shape as
 * BOOTSTRAP_BUGS, but bot-agnostic: the button URL carries ?bot= (every bot
 * serves the shell), and without one the page says so instead of guessing.
 */
const BOOTSTRAP_APP = [
  '<!doctype html>',
  '<html lang="en"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>Mini App</title>',
  '<script src="https://telegram.org/js/telegram-web-app.js"></script>',
  '<style>html,body{margin:0;height:100%;background:#0b1220;color:#f8fafc;',
  'font:14px system-ui;display:flex;align-items:center;justify-content:center;',
  'text-align:center;padding:24px}</style>',
  '</head><body><div id="m">opening the mini app\u2026</div>',
  '<script>',
  '(function () {',
  '  var m = document.getElementById("m");',
  '  var attempts = 0;',
  '  function tryProceed() {',
  '    attempts++;',
  '    var bot = (typeof location !== "undefined" && location.search && new URLSearchParams(location.search).get("bot")) || "";',
  '    var initData = "";',
  '    if (typeof Telegram !== "undefined" && Telegram && Telegram.WebApp) {',
  '      if (Telegram.WebApp.ready) Telegram.WebApp.ready();',
  '      if (Telegram.WebApp.expand) Telegram.WebApp.expand();',
  '      if (Telegram.WebApp.initData) initData = Telegram.WebApp.initData;',
  '    }',
  '    if (initData) {',
  '      if (!bot) {',
  '        if (m) m.textContent = "no bot \u2014 open this from a bot button in Telegram";',
  '        return;',
  '      }',
  '      if (typeof location !== "undefined" && location.replace) {',
  '        location.replace("/app/?bot=" + encodeURIComponent(bot) + "&initData=" + encodeURIComponent(initData));',
  '      }',
  '      return;',
  '    }',
  '    if (attempts < 20 && typeof setTimeout !== "undefined") {',
  '      setTimeout(tryProceed, 100);',
  '      return;',
  '    }',
    // A real browser has no Telegram initData and never will: forward it to
    // the ungated login entry instead of stranding it on a Telegram-only
    // refusal. No ?bot= is forwarded on purpose: the shell defaults Firebase
    // sessions to bot 'web', and a stale bot=vm would poison that (terminal
    // door + bag injection both key on the token's own bot).
    '    if (typeof location !== "undefined" && location.replace) {',
    '      var ftab=""; try { ftab=new URLSearchParams(location.search||"").get("tab")||""; } catch (e) {}',
    '      location.replace("/app/login" + (ftab ? "?tab=" + encodeURIComponent(ftab) : ""));',
    '      return;',
    '    }',
  '    if (m) m.textContent = "no initData \u2014 open this from a bot button in Telegram";',
  '  }',
  '  tryProceed();',
  '})();',
  '</script></body></html>',
].join("\n");

/**
 * Transparent upstream proxy (packet bug-board-miniapp, Node 5). Forwards
 * method/headers/body to the app server and streams the response back. The
 * target host is fixed (boardUpstream); only the path+query come from the
 * caller, so this cannot be aimed elsewhere.
 */
async function proxyPass(req, res, target, { headers: extraHeaders = null, resHeaders: extraResHeaders = null } = {}) {
  try {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (['host', 'connection', 'content-length', 'expect', 'transfer-encoding'].includes(String(k).toLowerCase())) continue;
      headers[k] = v;
    }
    // Extra headers win (e.g. the web UI's upstream Basic credential replaces
    // the caller's gateway Bearer token, which serve would refuse).
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) headers[k] = v;
    }
    // Stream the request body instead of buffering (2026-11-08): a 6MB base64
    // image previously sat in a chunks array + Buffer.concat while the host
    // was swapping, adding seconds and memory spikes before the upstream ever
    // saw the first byte. GET/HEAD have no body; Content-Length: 0 is empty.
    const hasBody = !['GET', 'HEAD'].includes(String(req.method || '').toUpperCase())
      && req.headers?.['content-length'] !== '0';
    const up = await fetch(String(target), {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: 'half',
    });
    const outHeaders = { 'cache-control': 'no-store' };
    const ct = up.headers.get('content-type');
    if (ct) outHeaders['content-type'] = ct;
    if (extraResHeaders) {
      for (const [k, v] of Object.entries(extraResHeaders)) outHeaders[k] = v;
    }
    res.writeHead(up.status, outHeaders);
    if (up.body) {
      for await (const c of up.body) {
        if (!res.write(c)) await new Promise((r) => res.once('drain', r));
      }
    }
    res.end();
  } catch (err) {
    logGatewayError(err);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'board upstream unreachable' }));
  }
}

function logGatewayError(err) {
  console.error('[tui-gateway] board proxy error:', err && err.message ? err.message : err);
}

/**
 * Cookieless auth shim for the opencode web UI. Telegram WebViews swallow
 * Set-Cookie (redirect and proxied alike), so the planted cookie never sticks
 * and every cookieless /api/* + /_assets/* 401s — the SPA shell renders
 * ("home") but data never loads. The shim persists the landing ?token= in
 * sessionStorage on first HTML load and appends it to every same-origin
 * fetch/XHR/EventSource, which the gateway already accepts as a query token.
 * Same-origin only, so the short-lived chat-bound token never leaks to a
 * third party (the page's only third-party request is telegram-web-app.js,
 * untouched). Exported for the sensor, not for browsers to import.
 */
export const WEB_AUTH_STORAGE_KEY = 'tui_token';
export function webAuthShimJs(cookieName = COOKIE_NAME, ttlSec = 900) {
  return `<script>(function(){try{var k=${JSON.stringify(WEB_AUTH_STORAGE_KEY)};var cn=${JSON.stringify(cookieName)};var q;try{q=new URLSearchParams(location.search).get('token')||''}catch(e){q=''}if(q){try{sessionStorage.setItem(k,q)}catch(e){}try{document.cookie=cn+'='+encodeURIComponent(q)+'; Secure; Path=/; SameSite=Strict; Max-Age=${ttlSec}'}catch(e){}}var t=q;if(!t){try{t=sessionStorage.getItem(k)||''}catch(e){t=''}}try{fetch('/__shim_diag?u='+(q?1:0)+'&s='+((t&&!q)?1:0),{method:'GET',keepalive:true}).catch(function(){})}catch(e){}if(!t)return;function add(u){try{var a=new URL(u,location.href);if(a.origin!==location.origin)return u;if(a.searchParams.get('token'))return u;a.searchParams.append('token',t);return a.pathname+a.search+a.hash}catch(e){return u}}if(window.fetch){var of=window.fetch;window.fetch=function(u,o){try{if(typeof u==='string'){u=add(u)}else if(u&&typeof u.url==='string'){var nu=add(u.url);if(nu!==u.url)u=new Request(nu,u)}}catch(e){}return of.call(this,u,o)}}if(window.XMLHttpRequest){var oo=window.XMLHttpRequest.prototype.open;window.XMLHttpRequest.prototype.open=function(m,u){try{arguments[1]=add(u)}catch(e){}return oo.apply(this,arguments)}}if(window.EventSource){var OE=window.EventSource;window.EventSource=function(u,c){try{u=add(u)}catch(e){}return new OE(u,c)};window.EventSource.prototype=OE.prototype}try{fetch('/__shim_diag?u=1&p=1',{method:'GET',keepalive:true}).catch(function(){})}catch(e){}try{var rn=function(){try{var u='/web/token'+(t?('?token='+encodeURIComponent(t)):'');fetch(u,{method:'GET',keepalive:true}).then(function(r){if(!r||!r.ok)return null;return r.json().catch(function(){return null})}).then(function(d){try{if(d&&d.token){t=d.token;sessionStorage.setItem(k,t);document.cookie=cn+'='+encodeURIComponent(t)+'; Secure; Path=/; SameSite=Strict; Max-Age=${ttlSec}'}}catch(e){}}).catch(function(){})}catch(e){}};setTimeout(rn,30000);setInterval(rn,600000)}catch(e){}try{if(navigator.serviceWorker){navigator.serviceWorker.getRegistrations().then(function(rs){rs.forEach(function(r){r.unregister()})}).catch(function(){})}}catch(e){}}catch(e){}})();</script>`;
}

/** Splice the auth shim into serve's HTML so it runs before the SPA bundle. */
export function injectWebAuthShim(html, cookieName = COOKIE_NAME, ttlSec = 900) {
  const shim = webAuthShimJs(cookieName, ttlSec);
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}${shim}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}<head>${shim}</head>`);
  return `${shim}${html}`;
}

/** Upstream query without the gateway credential: serve never needs ?token=.
 * Operates on the raw search string so surviving params keep their original
 * encoding (a URLSearchParams round-trip would re-encode `/` as `%2F`). */
export function webUpstreamQuery(search) {
  const qs = String(search || '').replace(/^\?/, '');
  if (!qs) return '';
  const kept = qs.split('&').filter((p) => p && decodeURIComponent(p.split('=')[0] || '') !== 'token');
  return kept.length ? `?${kept.join('&')}` : '';
}

/**
 * Proxy to the opencode web UI past the Telegram door. Stateless per request
 * (Basic is injected every time), so no serve-side session is needed and
 * nothing credential-shaped reaches the browser. SSE and assets stream chunk
 * by chunk; HTML is buffered once so the cookieless auth shim can be spliced
 * in before the SPA bundle. When the caller authenticated with a query/Bearer
 * token (no cookie yet — some Telegram WebViews swallow Set-Cookie on
 * redirects and proxied responses alike), the token is planted as the cookie
 * here AND the shim re-attaches it as a query token on every same-origin
 * fetch/XHR/EventSource, so cookieless subresource and /api/* requests pass
 * the same door instead of 401ing one by one.
 */
async function proxyWebUi(req, res, url, env, { ttlSec = 900, upstream = null, auth: laneAuth = null } = {}) {
  const auth = laneAuth !== null ? laneAuth : webUiAuthHeader(env);
  if (!auth) {
    res.writeHead(503, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'gateway has no OPENCODE_WEB_PASSWORD' }));
  }
  const bearer = String(req?.headers?.authorization || '').startsWith('Bearer ')
    ? String(req.headers.authorization).slice(7) : '';
  const queryToken = String(url?.searchParams?.get('token') || '');
  const hasCookie = String(req?.headers?.cookie || '').split(';')
    .some((part) => part.trim().startsWith(`${COOKIE_NAME}=`));
  // Plant only when the browser holds no cookie yet: with a cookie present
  // there is nothing to fix, and a differing query token must not clobber it.
  const plant = !hasCookie ? (bearer || queryToken) : '';
  const setCookie = plant
    ? `${COOKIE_NAME}=${encodeURIComponent(plant)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttlSec}`
    : null;
  // The gateway token authenticates AT the gateway; serve gets Basic only.
  const target = `${upstream || webUiUpstream(env)}${url.pathname}${webUpstreamQuery(url?.search)}`;
  try {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (['host', 'connection', 'content-length', 'expect', 'transfer-encoding'].includes(String(k).toLowerCase())) continue;
      headers[k] = v;
    }
    headers.authorization = auth;
    // Stream the request body instead of buffering (2026-11-08): a 6MB base64
    // image previously sat in a chunks array + Buffer.concat while the host
    // was swapping, adding seconds and memory spikes before the upstream ever
    // saw the first byte. GET/HEAD have no body; Content-Length: 0 is empty.
    const hasBody = !['GET', 'HEAD'].includes(String(req.method || '').toUpperCase())
      && req.headers?.['content-length'] !== '0';
    const up = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: 'half',
    });
    const ct = up.headers.get('content-type') || '';
    const outHeaders = { 'cache-control': 'no-store' };
    if (ct) outHeaders['content-type'] = ct;
    if (setCookie) outHeaders['set-cookie'] = setCookie;
    if (/text\/html/i.test(ct)) {
      const raw = Buffer.from(await up.arrayBuffer()).toString('utf8');
      const injected = injectWebAuthShim(raw, COOKIE_NAME, ttlSec);
      outHeaders['clear-site-data'] = '"cache"';
      res.writeHead(up.status, outHeaders);
      return res.end(injected);
    }
    res.writeHead(up.status, outHeaders);
    if (up.body) {
      for await (const c of up.body) {
        if (!res.write(c)) await new Promise((r) => res.once('drain', r));
      }
    }
    res.end();
  } catch (err) {
    logGatewayError(err);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'board upstream unreachable' }));
  }
}

/**
 * Transparent proxy to a same-box upstream app. Unlike proxyWebUi there is no
 * credential to substitute and no shim to inject: each app authenticates
 * itself (or, like the agenda app, has none and relies on this door). The
 * gateway door above already admitted the caller; this only moves bytes. The
 * full search string passes through untouched; the query is never logged.
 */
async function proxyHostUpstream(req, res, url, upstream, downError, { stripPrefix = '', stripToken = false } = {}) {
  let proximate = url.pathname;
  if (stripPrefix && (proximate === stripPrefix || proximate.startsWith(`${stripPrefix}/`))) {
    proximate = proximate.slice(stripPrefix.length) || '/';
  }
  const query = stripToken ? webUpstreamQuery(url?.search) : (url?.search || '');
  const target = `${String(upstream).replace(/\/+$/, '')}${proximate}${query}`;
  try {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (['host', 'connection', 'content-length'].includes(String(k).toLowerCase())) continue;
      headers[k] = v;
    }
    // Stream the request body instead of buffering (2026-11-08): a 6MB base64
    // image previously sat in a chunks array + Buffer.concat while the host
    // was swapping, adding seconds and memory spikes before the upstream ever
    // saw the first byte. GET/HEAD have no body; Content-Length: 0 is empty.
    const hasBody = !['GET', 'HEAD'].includes(String(req.method || '').toUpperCase())
      && req.headers?.['content-length'] !== '0';
    const up = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: 'half',
    });
    const outHeaders = { 'cache-control': 'no-store' };
    const ct = up.headers.get('content-type');
    if (ct) outHeaders['content-type'] = ct;
    const sc = typeof up.headers.getSetCookie === 'function' ? up.headers.getSetCookie() : [];
    if (sc && sc.length) outHeaders['set-cookie'] = sc;
    res.writeHead(up.status, outHeaders);
    if (up.body) {
      for await (const c of up.body) {
        if (!res.write(c)) await new Promise((r) => res.once('drain', r));
      }
    }
    res.end();
  } catch (err) {
    logGatewayError(err);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: downError || 'upstream unreachable' }));
  }
}

/**
 * The 302 target after a successful Telegram exchange. TEMP-DEBUG: with
 * TUI_PAGE_DEBUG=1 it also asks the page for its on-screen geometry readout,
 * so one phone screenshot carries the numbers. Remove both when the phone
 * layout is confirmed.
 */
export function landingLocationFor(botId, token, env = process.env) {
  const debug = String(env.TUI_PAGE_DEBUG || '') === '1' ? '&tui_measure=1' : '';
  return `${ttydPathFor(botId, env)}?token=${encodeURIComponent(token)}${debug}`;
}


/**
 * The bootstrap the Mini App opens.
 *
 * Telegram hands `initData` to the page through `Telegram.WebApp.initData`, not
 * in the URL, so a cold WebView arrives here with no credential at all. This
 * page reads it, puts it in the query, and lets the server do the exchange —
 * the HMAC never runs in the browser, where anyone could read it.
 */
const BOOTSTRAP = [
  '<!doctype html>',
  '<html lang="en"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>TUI</title>',
  '<script src="https://telegram.org/js/telegram-web-app.js"></script>',
  '<style>html,body{margin:0;height:100%;background:#0d0d0f;color:#e8e8ea;',
  'font:14px system-ui;display:flex;align-items:center;justify-content:center;',
  'text-align:center;padding:24px}</style>',
  '</head><body><div id="m">opening the terminal\u2026</div>',
  '<script>',
  '(function () {',
  '  var m = document.getElementById("m");',
  '  var attempts = 0;',
  '  function tryProceed() {',
  '    attempts++;',
  '    var bot = (typeof location !== "undefined" && location.search && new URLSearchParams(location.search).get("bot")) || "vm";',
  '    var initData = "";',
  '    if (typeof Telegram !== "undefined" && Telegram && Telegram.WebApp) {',
  '      if (Telegram.WebApp.ready) Telegram.WebApp.ready();',
  '      if (Telegram.WebApp.expand) Telegram.WebApp.expand();',
  '      if (Telegram.WebApp.initData) initData = Telegram.WebApp.initData;',
  '    }',
  '    if (!initData && typeof window !== "undefined" && window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData) {',
  '      initData = window.Telegram.WebApp.initData;',
  '    }',
  '    if (!initData && typeof location !== "undefined" && location.hash) {',
  '      try {',
  '        var hp = new URLSearchParams(location.hash.replace(/^#/, ""));',
  '        initData = hp.get("tgWebAppData") || "";',
  '      } catch (e) {}',
  '    }',
  '    if (initData) {',
  '      if (typeof location !== "undefined" && location.replace) {',
  '        location.replace("/?bot=" + encodeURIComponent(bot) + "&initData=" + encodeURIComponent(initData));',
  '      }',
  '      return;',
  '    }',
  '    if (attempts < 20 && typeof setTimeout !== "undefined") {',
  '      setTimeout(tryProceed, 100);',
  '      return;',
  '    }',
    // A real browser has no Telegram initData and never will: forward it to
    // the ungated login entry instead of stranding it on a Telegram-only
    // refusal. No ?bot= is forwarded on purpose: the shell defaults Firebase
    // sessions to bot 'web', and a stale bot=vm would poison that (terminal
    // door + bag injection both key on the token's own bot). No ?tab= either:
    // the shell opens its last-visited tab (or the terminal for a first
    // visit) — a forced tab=tui here rebooted expired sessions into the
    // terminal instead of the previous page (live 2026-10-11).
    '    if (typeof location !== "undefined" && location.replace) {',
    '      location.replace("/app/login");',
    '      return;',
    '    }',
  '    if (m) m.textContent = "no initData \u2014 open this from the /tui button in Telegram";',
  '  }',
  '  tryProceed();',
  '})();',
  '</script></body></html>',
].join("\n");

export const BOOTSTRAP_FLEET = [
  '<!doctype html>',
  '<html lang="en"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>Fleet</title>',
  '<script src="https://telegram.org/js/telegram-web-app.js"></script>',
  '<style>html,body{margin:0;height:100%;background:#0b1220;color:#f8fafc;',
  'font:14px system-ui;display:flex;align-items:center;justify-content:center;',
  'text-align:center;padding:24px}</style>',
  '</head><body><div id="m">opening fleet dashboard\u2026</div>',
  '<script>',
  '(function () {',
  '  var m = document.getElementById("m");',
  '  var attempts = 0;',
  '  function tryProceed() {',
  '    attempts++;',
  '    var bot = (typeof location !== "undefined" && location.search && new URLSearchParams(location.search).get("bot")) || "vm";',
  '    var initData = "";',
  '    if (typeof Telegram !== "undefined" && Telegram && Telegram.WebApp) {',
  '      if (Telegram.WebApp.ready) Telegram.WebApp.ready();',
  '      if (Telegram.WebApp.expand) Telegram.WebApp.expand();',
  '      if (Telegram.WebApp.initData) initData = Telegram.WebApp.initData;',
  '    }',
  '    if (!initData && typeof window !== "undefined" && window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData) {',
  '      initData = window.Telegram.WebApp.initData;',
  '    }',
  '    if (!initData && typeof location !== "undefined" && location.hash) {',
  '      try {',
  '        var hp = new URLSearchParams(location.hash.replace(/^#/, ""));',
  '        initData = hp.get("tgWebAppData") || "";',
  '      } catch (e) {}',
  '    }',
  '    if (initData) {',
  '      if (typeof location !== "undefined" && location.replace) {',
  '        location.replace("/fleet?bot=" + encodeURIComponent(bot) + "&initData=" + encodeURIComponent(initData));',
  '      }',
  '      return;',
  '    }',
  '    if (attempts < 20 && typeof setTimeout !== "undefined") {',
  '      setTimeout(tryProceed, 100);',
  '      return;',
  '    }',
    // A real browser has no Telegram initData and never will: forward it to
    // the ungated login entry instead of stranding it on a Telegram-only
    // refusal. No ?bot= is forwarded on purpose: the shell defaults Firebase
    // sessions to bot 'web', and a stale bot=vm would poison that (terminal
    // door + bag injection both key on the token's own bot).
    '    if (typeof location !== "undefined" && location.replace) {',
    '      location.replace("/app/login?tab=" + encodeURIComponent("fleet"));',
    '      return;',
    '    }',
  '    if (m) m.textContent = "no initData \u2014 open this from the /fleet button in Telegram";',
  '  }',
  '  tryProceed();',
  '})();',
  '</script></body></html>',
].join('\n');

import {
  getFleetTickets as getFleetTicketsStatus,
  recordFleetHeartbeat as recordFleetHeartbeatStatus,
  recordFleetSnapshot as recordFleetSnapshotStatus,
  getFleetSnapshot as getFleetSnapshotStatus,
  recordFleetUnified as recordFleetUnifiedStatus,
  getFleetUnified as getFleetUnifiedStatus,
  normalizeAgentPriority as normalizeAgentPriorityStatus,
  queueMacAction as queueMacActionStatus,
  createMacActionQueue as createMacActionQueueStatus,
  getDispatchableMacActions as getDispatchableMacActionsStatus,
  acknowledgeMacAction as acknowledgeMacActionStatus,
  getPendingMacActions as getPendingMacActionsStatus,
  getFleetNodes as getFleetNodesStatus,
  getFleetBots as getFleetBotsStatus,
  resetFleetState as resetFleetStateStatus,
  readVmPickerEntriesFresh as readVmPickerEntriesFreshStatus,
  readVmSessionRowsFresh as readVmSessionRowsFreshStatus,
  findVmSessionTarget as findVmSessionTargetStatus,
  FLEET_CACHE_TTL_MS,
} from './lib/fleet-status.mjs';

export const FLEET_SW_JS = [
  'const CACHE_NAME = "ht-fleet-offline-v1";',
  'self.addEventListener("install", (e) => { self.skipWaiting(); });',
  'self.addEventListener("activate", (e) => { e.waitUntil(self.clients.claim()); });',
  'self.addEventListener("fetch", (e) => {',
  '  const req = e.request;',
  '  if (req.method !== "GET") return;',
  '  const url = new URL(req.url);',
  '  if (!url.pathname.startsWith("/fleet") && !url.pathname.startsWith("/app")) return;',
  '  if (url.pathname === "/fleet/api/events") return;',
  '  e.respondWith((async () => {',
  '    const cache = await caches.open(CACHE_NAME);',
  '    try {',
  '      const net = await fetch(req);',
  '      if (net && net.status === 200) {',
  '        cache.put(req, net.clone());',
  '        if (url.pathname === "/fleet/app") cache.put("/fleet/app", net.clone());',
  '        if (url.pathname === "/fleet/api/state") cache.put("/fleet/api/state", net.clone());',
  '      }',
  '      return net;',
  '    } catch (err) {',
  '      const hit = (await cache.match(req)) || (await cache.match(url.pathname));',
  '      if (hit) return hit;',
  '      throw err;',
  '    }',
  '  })());',
  '});',
].join('\n');

import {
  REVIEW_IMAGE_MAX,
  getReviewContext as getReviewContextStatus,
  getReviewItems as getReviewItemsStatus,
  approveReviewItem as approveReviewItemStatus,
  commentReviewItem as commentReviewItemStatus,
  answerReviewItem as answerReviewItemStatus,
  answerQuestion as answerQuestionStatus,
  verifyProofFile as verifyProofFileStatus,
  resetReviewState as resetReviewStateStatus,
} from './lib/review-status.mjs';
import { notifyTodoEvent } from './lib/todo-notify.mjs';

export { FLEET_CACHE_TTL_MS };

export const BOOTSTRAP_REVIEW = [
  '<!doctype html>',
  '<html lang="en"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>Review</title>',
  '<script src="https://telegram.org/js/telegram-web-app.js"></script>',
  '<style>html,body{margin:0;height:100%;background:#0b1220;color:#f8fafc;',
  'font:14px system-ui;display:flex;align-items:center;justify-content:center;',
  'text-align:center;padding:24px}</style>',
  '</head><body><div id="m">opening review queue\u2026</div>',
  '<script>',
  '(function () {',
  '  var m = document.getElementById("m");',
  '  var attempts = 0;',
  '  function tryProceed() {',
  '    attempts++;',
  '    var bot = (typeof location !== "undefined" && location.search && new URLSearchParams(location.search).get("bot")) || "vm";',
  '    var initData = "";',
  '    if (typeof Telegram !== "undefined" && Telegram && Telegram.WebApp) {',
  '      if (Telegram.WebApp.ready) Telegram.WebApp.ready();',
  '      if (Telegram.WebApp.expand) Telegram.WebApp.expand();',
  '      if (Telegram.WebApp.initData) initData = Telegram.WebApp.initData;',
  '    }',
  '    if (!initData && typeof window !== "undefined" && window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData) {',
  '      initData = window.Telegram.WebApp.initData;',
  '    }',
  '    if (!initData && typeof location !== "undefined" && location.hash) {',
  '      try {',
  '        var hp = new URLSearchParams(location.hash.replace(/^#/, ""));',
  '        initData = hp.get("tgWebAppData") || "";',
  '      } catch (e) {}',
  '    }',
  '    if (initData) {',
  '      if (typeof location !== "undefined" && location.replace) {',
  '        location.replace("/review?bot=" + encodeURIComponent(bot) + "&initData=" + encodeURIComponent(initData));',
  '      }',
  '      return;',
  '    }',
  '    if (attempts < 20 && typeof setTimeout !== "undefined") {',
  '      setTimeout(tryProceed, 100);',
  '      return;',
  '    }',
    // A real browser has no Telegram initData and never will: forward it to
    // the ungated login entry instead of stranding it on a Telegram-only
    // refusal. No ?bot= is forwarded on purpose: the shell defaults Firebase
    // sessions to bot 'web', and a stale bot=vm would poison that (terminal
    // door + bag injection both key on the token's own bot).
    '    if (typeof location !== "undefined" && location.replace) {',
    '      location.replace("/app/login?tab=" + encodeURIComponent("review"));',
    '      return;',
    '    }',
  '    if (m) m.textContent = "no initData \u2014 open this from the /review button in Telegram";',
  '  }',
  '  tryProceed();',
  '})();',
  '</script></body></html>',
].join('\n');

/** Test-auth door for the review routes: same harness flag as the fleet. */
export function isReviewTestAuth(env = process.env) {
  return String(env.REVIEW_TEST_AUTH || env.FLEET_TEST_AUTH || '').trim() === '1';
}

/**
 * TUI session browser (META-1 P3.6, read side). The gateway never owned the
 * bot state maps; it reads them here, read-only, using bot-host's own
 * layout (`$HOME/.local/state/bot-host/<bot>/`). Writes stay in exactly one
 * place (`snapshotTuiOpen` below mirrors bot-host's `/tui` write shape, so
 * `tui-attach.sh` resolution cannot tell who recorded the row).
 */
export function tuiStateRoot(env = process.env) {
  const override = String(env.TUI_STATE_ROOT || '').trim();
  if (override) return override;
  return path.join(process.env.HOME || '/root', '.local', 'state', 'bot-host');
}

function readTuiJson(root, bot, name) {
  try {
    const raw = fs.readFileSync(path.join(root, bot, name), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const TUI_SCOPE_SEP = '\u0000';

function unscopeSessionId(value) {
  const s = String(value ?? '');
  const cut = s.indexOf(TUI_SCOPE_SEP);
  return cut === -1
    ? { workspace: '', sessionId: s.trim() }
    : { workspace: s.slice(0, cut), sessionId: s.slice(cut + 1).trim() };
}

function surfaceForModelRef(model) {
  const raw = String(model || '').trim().toLowerCase();
  if (raw.startsWith('cline:')) return 'cline';
  if (raw.startsWith('gemini:')) return 'gemini';
  if (raw.startsWith('commandcode:')) return 'commandcode';
  return 'opencode';
}

function leaseHeldFor(chatLeases, chatId, maxAgeSec = 1800, now = Date.now()) {
  const entry = chatLeases?.[String(chatId)];
  if (!entry || typeof entry !== 'object') return false;
  const ts = Number(entry.startedAt ?? entry.heartbeat ?? NaN);
  // A corrupt timestamp fails safe to HELD (same rule as tui-attach.sh):
  // delay, never corrupt a live turn.
  if (!Number.isFinite(ts) || ts <= 0) return true;
  return now - ts <= maxAgeSec * 1000;
}

/**
 * One row per chat with a session on any lane. Pure read — safe to call
 * from the endpoint and from the sensor with a fixture root.
 */
export function listTuiSessions({ env = process.env, root = null, bot = '', now = Date.now() } = {}) {
  const dir = root || tuiStateRoot(env);
  const sessions = readTuiJson(dir, bot, 'sessions.json');
  const clineSessions = readTuiJson(dir, bot, 'cline-sessions.json');
  const commandcodeSessions = readTuiJson(dir, bot, 'commandcode-sessions.json');
  const prefs = readTuiJson(dir, bot, 'prefs.json');
  const leases = readTuiJson(dir, bot, 'leases.json');
  const tuiOpen = readTuiJson(dir, bot, 'tui-open.json');
  const tuiLease = readTuiJson(dir, bot, 'tui-lease.json');
  const chatIds = new Set([
    ...Object.keys(sessions),
    ...Object.keys(clineSessions),
    ...Object.keys(commandcodeSessions),
    ...Object.keys(prefs).filter((k) => k !== '__meta'),
  ]);
  const rows = [];
  for (const chatId of chatIds) {
    const prefModel = String(prefs[chatId]?.model || '');
    const snapshot = tuiOpen.chatId === chatId ? tuiOpen : null;
    const model = prefModel || String(snapshot?.model || '');
    const surface = snapshot?.surface || surfaceForModelRef(model);
    const map = surface === 'cline' ? clineSessions : surface === 'commandcode' ? commandcodeSessions : sessions;
    const { workspace, sessionId } = unscopeSessionId(map[chatId]);
    if (!sessionId && !snapshot?.sessionId) continue;
    rows.push({
      chatId: String(chatId),
      surface,
      model,
      sessionId: sessionId || String(snapshot?.sessionId || ''),
      workspace: workspace || String(snapshot?.workspace || ''),
      leaseHeld: leaseHeldFor(leases, chatId, 1800, now),
      lastOpenAt: snapshot?.at || '',
    });
  }
  const hb = Number(tuiLease.heartbeat || 0);
  const openNow = hb > 0 && now - hb <= 60000 ? tuiLease : null;
  return { chats: rows, openNow };
}

/**
 * Record which chat opened the terminal (the `/tui` write shape, mirrored).
 * Resolves the session exactly like the open path: live map row first,
 * snapshot fallback never. Returns the row or null when there is nothing
 * shared to attach to (the attach script refuses those the same way).
 */
export function snapshotTuiOpen({ env = process.env, root = null, bot = '', chatId = '', now = Date.now() } = {}) {
  const dir = root || tuiStateRoot(env);
  const cleanChat = String(chatId || '').trim();
  if (!cleanChat) return null;
  const sessions = readTuiJson(dir, bot, 'sessions.json');
  const clineSessions = readTuiJson(dir, bot, 'cline-sessions.json');
  const commandcodeSessions = readTuiJson(dir, bot, 'commandcode-sessions.json');
  const prefs = readTuiJson(dir, bot, 'prefs.json');
  const prev = readTuiJson(dir, bot, 'tui-open.json');
  const prefModel = String(prefs[cleanChat]?.model || '');
  const model = prefModel || (prev.chatId === cleanChat ? String(prev.model || '') : '');
  const surface = (prev.chatId === cleanChat && prev.surface) || surfaceForModelRef(model);
  const map = surface === 'cline' ? clineSessions : surface === 'commandcode' ? commandcodeSessions : sessions;
  const { workspace, sessionId } = unscopeSessionId(map[cleanChat]);
  const sid = sessionId || (prev.chatId === cleanChat ? String(prev.sessionId || '') : '');
  const ws = workspace || (prev.chatId === cleanChat ? String(prev.workspace || '') : '');
  // Shared-session lanes with no session are a refusal, not a blank row
  // (live 2026-10-04: a null snapshot reads as a broken record afterwards).
  if ((surface === 'opencode' || surface === 'commandcode') && !sid) return null;
  if (surface === 'gemini') return null;
  const row = {
    chatId: cleanChat,
    surface,
    model,
    sessionId: sid,
    workspace: ws,
    at: new Date(now).toISOString(),
  };
  try {
    fs.mkdirSync(path.join(dir, bot), { recursive: true });
    fs.writeFileSync(path.join(dir, bot, 'tui-open.json'), JSON.stringify(row));
  } catch {
    return null;
  }
  return row;
}

export async function getReviewItems(opts = {}) {
  return getReviewItemsStatus(opts);
}

export function resetReviewStateForTest() {
  resetReviewStateStatus();
}

/** Read a small JSON POST body (review approve/comment). Rejects oversize. */
export function readJsonBody(req, { maxBytes = 8192 } = {}) {
  return new Promise((resolve) => {
    let body = '';
    let tooBig = false;
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > maxBytes) tooBig = true;
    });
    req.on('end', () => {
      if (tooBig) return resolve({ ok: false, error: 'body too large' });
      try {
        resolve({ ok: true, json: JSON.parse(body || '{}') });
      } catch {
        resolve({ ok: false, error: 'invalid json' });
      }
    });
    req.on('error', () => resolve({ ok: false, error: 'body read failed' }));
  });
}

export const FLEET_LEASE_TTL_MS = 2 * 60 * 1000;
export const FLEET_IDLE_TTL_MS = 10 * 60 * 1000;

const proofShotCache = new Map();
const PROOF_SHOT_TTL_MS = 10 * 60 * 1000;

/**
 * Fetch a proof screenshot's bytes from Drive, once per file per TTL.
 *
 * The proof column holds Drive links to private files, so the browser cannot
 * render one directly. This runs on the same governed identity that already
 * reads the sheet — no second Google client, no new credential — and hands the
 * gateway a byte buffer to stream. Small, in-memory, expiring; a miss returns
 * null and the cell falls back to its text.
 */
export async function loadProofShot(fileId, { env = process.env, now = Date.now() } = {}) {
  const hit = proofShotCache.get(fileId);
  if (hit && hit.expiresAt > now) return hit.value;
  try {
    const { loadHostEnv, identityFromEnv, accessToken, downloadFile } = await import('./lib/google-store.mjs');
    loadHostEnv('', env);
    const tok = await accessToken(identityFromEnv(env));
    if (!tok.ok) return null;
    const got = await downloadFile(fileId, tok.token);
    if (!got.ok) return null;
const buf = Buffer.isBuffer(got.bytes) ? got.bytes : Buffer.from(got.bytes || '');
    if (!buf.length) return null;
    const type = /png/i.test(got.name || '') ? 'image/png'
      : /webp/i.test(got.name || '') ? 'image/webp'
        : /gif/i.test(got.name || '') ? 'image/gif'
          : 'image/jpeg';
    const value = { bytes: buf, type };
    proofShotCache.set(fileId, { value, expiresAt: now + PROOF_SHOT_TTL_MS });
    return value;
  } catch {
    return null;
  }
}

export const fleetSseClients = new Set();

/**
 * Secret check for the full-snapshot door (and any future telemetry route
 * that spans every host). A snapshot describes every channel, so host scope
 * is not applied — the accepted secret set matches `/fleet/api/heartbeat`.
 */
export function authenticateFleetTelemetry({ req, url, env = {}, secret = '' } = {}) {
  const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
  const reqSecret = req.headers['x-fleet-telemetry-secret'] || url.searchParams.get('secret') || '';
  const claimedHost = String(req.headers['x-fleet-host'] || '').trim().toLowerCase();
  const defaultSecret = String(env.FLEET_TELEMETRY_SECRET || secret || '').trim();

  if (isTestAuth && !reqSecret && !claimedHost) return { ok: true, host: null, claimedHost };
  if (!reqSecret) return { ok: false, reason: 'unauthenticated: missing telemetry secret' };
  if (defaultSecret && reqSecret === defaultSecret) return { ok: true, host: null, claimedHost };

  // Check per-host secrets (e.g. FLEET_SECRET_MAC, FLEET_TELEMETRY_SECRET_MAC)
  for (const [k, v] of Object.entries(env)) {
    if (!v) continue;
    let h = null;
    if (k.startsWith('FLEET_SECRET_')) h = k.slice('FLEET_SECRET_'.length).toLowerCase();
    else if (k.startsWith('FLEET_TELEMETRY_SECRET_')) h = k.slice('FLEET_TELEMETRY_SECRET_'.length).toLowerCase();
    if (h && reqSecret === String(v).trim()) return { ok: true, host: h, claimedHost };
  }

  if (isTestAuth && reqSecret === 'valid-secret') return { ok: true, host: null, claimedHost };
  return { ok: false, reason: 'invalid telemetry secret' };
}

// #1005: a Mac-only partial snapshot carries local Mac metrics (and sometimes
// Mac cron jobs) but never the VPS2-authoritative fleet state. Merging it must
// never blank VPS2's machines, agent_pool, pipeline, cron, watches or needs_you.
export const MAC_STANDDOWN_MS = 90 * 1000;
const MAC_PARTIAL_EMPTY_FIELDS = ['agent_pool', 'watches', 'needs_you', 'agents'];
const VPS2_AUTHORITATIVE_FIELDS = [
  'agent_pool', 'pipeline', 'watches', 'needs_you', 'projects', 'heals',
  'error_log', 'unlabelled', 'allowance', 'capacity', 'scorecard',
  'blocked_causes', 'awaiting_unset',
];

function isNonEmptyDocField(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return value !== undefined && value !== null && value !== '';
}

export function isMacOnlyUnified(doc) {
  if (!doc || typeof doc !== 'object') return false;
  const machines = Array.isArray(doc.machines) ? doc.machines : [];
  if (machines.some((m) => String(m?.host || '').toLowerCase() !== 'mac')) return false;
  const source = String(doc.source_machine || '').trim().toLowerCase();
  if (source === 'mac') return true;
  const authority = Array.isArray(doc.authoritative_machines) ? doc.authoritative_machines : [];
  if (authority.length && authority.every((h) => String(h || '').trim().toLowerCase() === 'mac')) return true;
  // Mac's pusher attaches only Mac cron jobs (authoritative_machines: ['mac']).
  const cron = doc.cron && typeof doc.cron === 'object' ? doc.cron : null;
  const cronAuthority = cron && Array.isArray(cron.authoritative_machines) ? cron.authoritative_machines : [];
  const cronMacOnly = cron && String(cron.source_machine || '').toLowerCase() === 'mac'
    && cronAuthority.length && cronAuthority.every((h) => String(h || '').trim().toLowerCase() === 'mac');
  if (cronMacOnly && !MAC_PARTIAL_EMPTY_FIELDS.some((key) => isNonEmptyDocField(doc[key]))) return true;
  return !MAC_PARTIAL_EMPTY_FIELDS.some((key) => isNonEmptyDocField(doc[key]))
    && !isNonEmptyDocField(cron);
}

export function hasVps2Authority(doc) {
  if (!doc || typeof doc !== 'object') return false;
  if (String(doc.source_machine || '').toLowerCase() === 'vps2') return true;
  if (String(doc.source_machine || '').toLowerCase() === 'vps') return true;
  if (Array.isArray(doc.authoritative_machines)
      && doc.authoritative_machines.some((h) => /^vps[234]$/i.test(String(h || '').trim()))) return true;
  if (Array.isArray(doc.authoritative_machines)
      && doc.authoritative_machines.some((h) => /^vps$/i.test(String(h || '').trim()))) return true;
  if (Array.isArray(doc.machines)
    && doc.machines.some((m) => /^vps$/i.test(String(m?.host || '').trim()))) return true;
  return Array.isArray(doc.machines)
    && doc.machines.some((m) => /^vps[234]$/i.test(String(m?.host || '').trim()));
}

// VPS2 was terminated 2026-12-27; its jobs must not survive a gateway merge
// forever just because an older authoritative document still lists them.
const RETIRED_CRON_MACHINES = new Set(['vps2']);

export function mergeCronDocs(base, extra) {
  const baseDoc = base && typeof base === 'object' ? base : {};
  const extraDoc = extra && typeof extra === 'object' ? extra : {};
  const jobs = new Map();
  const extraMachines = new Set();
  for (const key of ['source_machine', 'machine']) {
    const machine = String(extraDoc[key] || '').trim().toLowerCase();
    if (machine) extraMachines.add(machine);
  }
  if (Array.isArray(extraDoc.authoritative_machines)) {
    for (const machine of extraDoc.authoritative_machines) {
      const normalized = String(machine || '').trim().toLowerCase();
      if (normalized) extraMachines.add(normalized);
    }
  }
  for (const job of Array.isArray(extraDoc.jobs) ? extraDoc.jobs : []) {
    if (!job || typeof job !== 'object') continue;
    const machine = String(job.machine || '').trim().toLowerCase();
    if (machine) extraMachines.add(machine);
  }
  for (const job of Array.isArray(baseDoc.jobs) ? baseDoc.jobs : []) {
    if (!job || typeof job !== 'object') continue;
    const machine = String(job.machine || '').trim().toLowerCase();
    const name = String(job.id || job.name || '').trim();
    const scope = String(job.scope || '').trim().toLowerCase();
    if (!machine || !name || RETIRED_CRON_MACHINES.has(machine) || extraMachines.has(machine)) continue;
    jobs.set([machine, scope, name].join('|'), job);
  }
  for (const job of Array.isArray(extraDoc.jobs) ? extraDoc.jobs : []) {
    if (!job || typeof job !== 'object') continue;
    const machine = String(job.machine || '').trim().toLowerCase();
    const name = String(job.id || job.name || '').trim();
    const scope = String(job.scope || '').trim().toLowerCase();
    if (!machine || !name || RETIRED_CRON_MACHINES.has(machine)) continue;
    jobs.set([machine, scope, name].join('|'), job);
  }
  const history = [];
  const seen = new Set();
  for (const doc of [extraDoc, baseDoc]) {
    const rows = Array.isArray(doc.history) ? doc.history : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const key = [row.at, row.machine, row.scope, row.job, row.action, row.result].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      history.push(row);
    }
  }
  history.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const outJobs = [...jobs.values()];
  outJobs.sort((a, b) => {
    const tone = (j) => j.stale || j.overdue || /failed|failure|error/i.test(String(j.last_result || '')) ? 0 : 1;
    return tone(a) - tone(b) || String(a.machine || '').localeCompare(String(b.machine || ''))
      || String(a.name || '').localeCompare(String(b.name || ''));
  });
  const sourceMachine = String(extraDoc.source_machine || baseDoc.source_machine || '').trim().toLowerCase();
  const authoritativeMachines = new Set();
  for (const doc of [baseDoc, extraDoc]) {
    if (Array.isArray(doc.authoritative_machines)) {
      for (const machine of doc.authoritative_machines) {
        const normalized = String(machine || '').trim().toLowerCase();
        if (normalized) authoritativeMachines.add(normalized);
      }
    }
    if (doc.source_machine) authoritativeMachines.add(String(doc.source_machine).trim().toLowerCase());
  }
  return {
    schema: 'fleet-cron/v1',
    generated_at: String(extraDoc.generated_at || baseDoc.generated_at || ''),
    enabled_count: outJobs.filter((job) => job.enabled === true).length,
    jobs: outJobs,
    history: history.slice(0, 100),
    ...(sourceMachine ? { source_machine: sourceMachine } : {}),
    ...(authoritativeMachines.size ? { authoritative_machines: [...authoritativeMachines].sort() } : {}),
  };
}

/**
 * #1005: merge a Mac-only partial unified document into the VPS2 authoritative
 * document. Returns { standDown: true } when VPS2 pushed recently so a Macbeat
 * cannot even update the Mac row during the stand-down window.
 */
export function mergeMacPartialUnified(existing, incoming, { now = Date.now(), standDownMs = MAC_STANDDOWN_MS } = {}) {
  const base = existing && typeof existing === 'object' ? { ...existing } : null;
  if (base) {
    delete base.ageSec;
    delete base.stale;
    delete base.receivedAt;
  }
  const vps2Fresh = base && hasVps2Authority(base)
    && typeof existing.ageSec === 'number'
    && existing.ageSec * 1000 <= standDownMs;
  if (vps2Fresh) {
    return { standDown: true, merged: false, unified: base };
  }
  if (!base || !isMacOnlyUnified(incoming)) {
    return { standDown: false, merged: false, unified: { ...incoming } };
  }
  const merged = { ...base, ...incoming };
  for (const key of VPS2_AUTHORITATIVE_FIELDS) {
    if (base[key] !== undefined) merged[key] = base[key];
    else delete merged[key];
  }
  const nonMac = (Array.isArray(base.machines) ? base.machines : [])
    .filter((m) => String(m?.host || '').toLowerCase() !== 'mac');
  const macRows = (Array.isArray(incoming.machines) ? incoming.machines : [])
    .filter((m) => String(m?.host || '').toLowerCase() === 'mac');
  merged.machines = nonMac.concat(macRows);
  if (incoming.cron) merged.cron = mergeCronDocs(base.cron, incoming.cron);
  else if (base.cron) merged.cron = base.cron;
  merged.source_machine = String(base.source_machine || 'vps2').toLowerCase();
  if (base.generated_at) merged.generated_at = base.generated_at;
  merged.mac_updated_at = String(incoming.generated_at || '');
  return { standDown: false, merged: true, unified: merged };
}

export const reviewSseClients = new Set();

export function broadcastReviewEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of reviewSseClients) {
    try {
      res.write(payload);
    } catch {
      reviewSseClients.delete(res);
    }
  }
}

export function recordFleetHeartbeat(payload, opts = {}) {
  const res = recordFleetHeartbeatStatus(payload, opts);
  if (res.ok && res.node) {
    broadcastFleetEvent('heartbeat', res.node);
  }
  return res;
}

export function resetFleetStateForTest() {
  resetFleetStateStatus();
}

export function getFleetNodes(opts = {}) {
  return getFleetNodesStatus(opts);
}

export function broadcastFleetEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of fleetSseClients) {
    try {
      res.write(payload);
    } catch {
      fleetSseClients.delete(res);
    }
  }
}

export async function getFleetTickets(opts = {}) {
  return getFleetTicketsStatus(opts);
}

export async function getFleetBots(opts = {}) {
  return getFleetBotsStatus(opts);
}

/**
 * The token the caller presented, wherever they put it. A browser navigating
 * with the HttpOnly cookie is the normal path; the header and the query are
 * accepted too so a curl proof (and any future server-side caller) can use the
 * same door rather than a second, weaker one.
 */
function presentedToken(req, url) {
  return cookieValue(req, COOKIE_NAME)
    || (String(req.headers.authorization || '').startsWith('Bearer ')
        ? String(req.headers.authorization).slice(7)
        : '')
    || (url ? String(url.searchParams.get('token') || '') : '');
}

/** All tokens the caller presented, in preference order. */
function presentedTokens(req, url) {
  return [
    cookieValue(req, COOKIE_NAME),
    (String(req.headers.authorization || '').startsWith('Bearer ')
      ? String(req.headers.authorization).slice(7)
      : ''),
    (url ? String(url.searchParams.get('token') || '') : ''),
  ].filter((t) => typeof t === 'string' && t.length > 0);
}

/**
 * verifyAnyToken plus the page-URL fallback: parser-fired, worker and
 * pre-patch clients present the landed ?token= as same-host Referer with no
 * code needing to run. Same bearer, same short-lived chat-bound token — no
 * weaker door, just one more channel. Exported for the sensor.
 */
export function verifyWithRefererFallback(req, url, secret, { renewGraceSec = 0, botId = '', maxAgeSec = 0 } = {}) {
  const direct = verifyAnyToken(req, url, secret, { renewGraceSec, botId, maxAgeSec });
  if (direct.ok && !direct.renew) return direct;
  // A live token presented as Referer beats a renewal anywhere else, and — like
  // the query token — it is still subject to the path's bot.
  const rt = refererToken(req);
  if (rt) {
    const via = verifyToken(rt, secret, { renewGraceSec, maxAgeSec });
    if (via.ok && botMatches(via, botId)) return via;
  }
  return direct;
}

/**
 * Does this verdict's bot own the terminal the path names?
 *
 * The historical carve-out is preserved: the `vm` path also accepts any token
 * that is not `vm2`'s, which is how the default bot's terminal stayed usable
 * while a second bot was added. Everything else must match exactly.
 */
function botMatches(verdict, botId) {
  if (!botId) return true;
  if (verdict.botId === botId) return true;
  return botId === 'vm' && verdict.botId !== 'vm2';
}

/**
 * Accept when ANY presented token verifies: a stale cookie must not shadow a
 * fresh query token.
 *
 * When `botId` is given, only a token for THAT bot counts — and a valid token
 * for a DIFFERENT bot must not end the search. That second half fixes a live
 * defect: one host-wide cookie is shared by every bot behind this gateway, so
 * opening a second bot's terminal evicts the first one's cookie, and the first
 * tab then presents a token that verifies but belongs to the wrong bot. It used
 * to answer 401 to the only credential that tab held; falling through to the
 * caller's own query/Referer token keeps the page working instead.
 */
function verifyAnyToken(req, url, secret, { renewGraceSec = 0, botId = '', maxAgeSec = 0 } = {}) {
  let verdict = { ok: false, reason: 'bad token' };
  let foreignBot = '';
  for (const t of presentedTokens(req, url)) {
    const got = verifyToken(t, secret, { renewGraceSec, maxAgeSec });
    if (!got.ok) continue;
    if (!botMatches(got, botId)) {
      // Remember it for the refusal log, but keep looking: a later token may be
      // the one this path actually owns.
      foreignBot = foreignBot || got.botId;
      continue;
    }
    // A renewal-admitted token must not shadow a live one presented later, so
    // the first LIVE match still wins: keep looking, and only remember a
    // renewal as the fallback.
    if (!got.renew) return got;
    verdict = got;
  }
  if (verdict.ok) return verdict;
  if (foreignBot) return { ok: false, reason: `token is for bot=${foreignBot} — this path is another bot's terminal` };
  return verdict;
}

/**
 * The token in the page URL that sent this request, if any. Same-origin
 * subresource, fetch, XHR and SSE requests carry `Referer: <page url>` by
 * default, and our landed page URL holds `?token=` — so a cookieless browser
 * that loaded the page still presents its credential on every request the
 * parser or any client (shimmed or not, worker or window) fires, without any
 * code needing to run first. Same-host only, so an external page cannot spend
 * a token it merely saw; and it is still just a bearer for the same
 * short-lived chat-bound token the query already accepts — no weaker door.
 * Exported for the sensor. Never log its value.
 */
export function refererToken(req) {
  const ref = String(req?.headers?.referer || req?.headers?.referrer || '');
  if (!ref) return '';
  let u;
  try {
    u = new URL(ref);
  } catch {
    return '';
  }
  const reqHost = String(req?.headers?.host || '').split(':')[0].trim().toLowerCase();
  if (!reqHost || u.hostname.toLowerCase() !== reqHost) return '';
  return u.searchParams.get('token') || '';
}

/**
 * Non-secret shape of a web refusal, for logs: which credential channels
 * were present (never values). A stuck phone screen reads as identical `web
 * refused` lines; the shape says whether the client sent nothing at all
 * (client-side attach failed) or something invalid (replay/expiry).
 */
export function describeWebRefusal(req, url) {
  const bits = [];
  bits.push(String(req?.headers?.cookie || '').length ? 'cookie' : 'nocookie');
  const ref = String(req?.headers?.referer || req?.headers?.referrer || '');
  if (!ref) bits.push('noreferer');
  else {
    try {
      const u = new URL(ref);
      const same = u.hostname.toLowerCase() === String(req?.headers?.host || '').split(':')[0].trim().toLowerCase();
      bits.push(same ? (u.searchParams.get('token') ? 'referertoken' : 'referernotoken') : 'refererforeign');
    } catch {
      bits.push('refererbad');
    }
  }
  bits.push(url && url.searchParams.get('token') ? 'querytoken' : 'noquerytoken');
  if (String(req?.headers?.authorization || '').startsWith('Bearer ')) bits.push('bearer');
  const ua = String(req?.headers?.['user-agent'] || '');
  bits.push(/headless/i.test(ua) ? 'uaheadless' : /\bwv\b|; wv\)|\.wv/i.test(ua) ? 'uawv' : 'uastd');
  return bits.join(' ');
}

function cookieValue(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

function publicMacAction(action) {
  if (action?.type !== 'send_message') return action;
  const { message, ...safeAction } = action;
  return { ...safeAction, messageLength: typeof message === 'string' ? message.length : 0 };
}

const MAX_MAC_ACTION_BYTES = 16 * 1024;

/** Read and normalise the local ~/.fleet/agent-priority.json fallback (Dell worker). */
export function readLocalAgentPriorityStatus({ env = process.env } = {}) {
  const explicit = String(env?.FLEET_AGENT_PRIORITY_PATH || env?.FLEET_PRIORITY_PATH || '').trim();
  const home = String(env?.HOME || env?.USERPROFILE || '').trim();
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (home) candidates.push(path.join(home, '.fleet', 'agent-priority.json'));
  for (const filePath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const normalized = normalizeAgentPriorityStatus(parsed);
      if (normalized) return normalized;
    } catch {
      // Missing/unreadable/malformed fallback is honest null.
    }
  }
  return null;
}

/** Prefer the pushed unified snapshot document, then the local Dell fallback. */
export function resolveAgentPriorityStatus(unified, { env = process.env } = {}) {
  const fromUnified = normalizeAgentPriorityStatus(
    unified && typeof unified === 'object'
      ? (unified.agent_priority ?? unified.agentPriority)
      : null,
  );
  return fromUnified || readLocalAgentPriorityStatus({ env });
}

export function createGateway({ env = process.env, log = () => {}, forge = null } = {}) {
  const secret = env.TUI_GATEWAY_SECRET || '';
  const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
  const actionQueuePath = String(env.FLEET_MAC_ACTION_QUEUE_PATH || '').trim() ||
    (isTestAuth ? '' : path.join(REPO_ROOT, '.cache', 'fleet-mac-actions.json'));
  const macActionQueue = createMacActionQueueStatus({ filePath: actionQueuePath });
  const ttl = Number(env.TUI_SESSION_TTL_SEC || 900);
  // How long past its own expiry a correctly-signed token may still be RENEWED.
  // 0 disables renewal entirely, which restores the old hard cliff.
  const renewGrace = Number(env.TUI_TOKEN_RENEW_GRACE_SEC || 3600);
  // The ABSOLUTE cliff: how long a session may live however often it renews.
  // `renewGrace` bounds one token's slide past its own expiry; this bounds the
  // slide itself, so a page left open cannot renew into a permanent credential.
  // 0 disables it. Default 12h — well past a working day, short enough that an
  // abandoned tab dies on its own.
  const sessionMax = Number(env.TUI_SESSION_MAX_SEC || 43200);
  // ttyd's own credential, base64 of user:password. It is substituted for the
  // caller's session token on the way upstream and is never sent to a browser.
  const ttydCredential = String(env.TUI_TTYD_CREDENTIAL || '').trim();

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    // Never log the query: it carries the raw initData.
    log(`${req.method} ${url.pathname}`);

    // Bag audit host: the whole host proxies to the standalone app behind
    // the shared door — placed before every path route (including `/`),
    // because on this host even `/` belongs to the bag app, not the TUI.
    // A sub-path mount would break the app's absolute `/api/*` calls
    // without HTML rewriting, which this gateway never does. Upstream auth
    // (`?k=` / cookie / `/api/tgauth`) untouched; never log the query.
    if (isTgtgHost(req, env)) {
      let tgtgVerdict = verifyAnyToken(req, url, secret);
      if (!tgtgVerdict.ok) {
        const rt = refererToken(req);
        if (rt) tgtgVerdict = verifyToken(rt, secret);
      }
      const bagViewKey = String(env.TGTG_VIEW_KEY || '').trim();
      if (!tgtgVerdict.ok && bagViewKey) {
        // The bag keeps its own credential, and the page loads direct from
        // Caddy today — refusing here would break the live TG button. A
        // valid viewer cookie, or the Telegram auth exchange itself (the
        // bag's initData allowlist stays intact inside), admits without a
        // gateway token. Constant-time compare; an unset key never matches.
        const presentedCookie = String(cookieValue(req, 'tgtg_view') || '');
        if (presentedCookie &&
            presentedCookie.length === bagViewKey.length &&
            crypto.timingSafeEqual(Buffer.from(presentedCookie), Buffer.from(bagViewKey))) {
          tgtgVerdict = { ok: true, botId: '', chatId: '', via: 'bag-cookie' };
        } else if (url.pathname === '/api/tgauth' && req.method === 'POST') {
          tgtgVerdict = { ok: true, botId: '', chatId: '', via: 'bag-tgauth' };
        }
      }
      if (!tgtgVerdict.ok) {
        log(`tgtg refused (${tgtgVerdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: tgtgVerdict.reason }));
      }
      // Browser (Firebase) sessions carry no Telegram initData for the bag
      // app's own /api/tgauth, so the gateway presents the viewer credential
      // upstream itself — per request, never to the browser, never logged
      // (env TGTG_VIEW_KEY, same value as the bag service's own VIEW_KEY).
      // Telegram sessions keep the native tgauth path, so the bag's
      // per-user allowlist still applies to every Telegram session.
      if ((tgtgVerdict.botId === 'web' || tgtgVerdict.botId === 'webop') && bagViewKey) {
        const prevCookie = String(req.headers.cookie || '').trim();
        req.headers.cookie = prevCookie ? `${prevCookie}; tgtg_view=${bagViewKey}` : `tgtg_view=${bagViewKey}`;
      }
      return proxyHostUpstream(req, res, url, tgtgUpstream(env), 'bag upstream unreachable');
    }

    // Agenda host: tax calendar, agenda, hostel scout behind the same door.
    // Same whole-host pattern (absolute `/api/*` paths). Unlike the bag app
    // there is no upstream auth to preserve — the app is loopback-only, so
    // this door is its only public gate and nothing serves anonymously.
    if (isAgendaHost(req, env)) {
      let agendaVerdict = verifyAnyToken(req, url, secret);
      if (!agendaVerdict.ok) {
        const rt = refererToken(req);
        if (rt) agendaVerdict = verifyToken(rt, secret);
      }
      if (!agendaVerdict.ok) {
        log(`agenda refused (${agendaVerdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: agendaVerdict.reason }));
      }
      return proxyHostUpstream(req, res, url, agendaUpstream(env), 'agenda upstream unreachable');
    }

    // Agenda sections on the app host (/agenda/*): the tax calendar, agenda
    // and hostel scout are sections (?tab=) of one upstream app whose
    // absolute asset/API paths demand whole-app proxying — which a path
    // prefix cannot do unless the prefix is stripped here (it is) and the
    // app addresses relatively (it does after the companion change).
    if (url.pathname === '/agenda' || url.pathname.startsWith('/agenda/')) {
      const agendaVerdict = verifyWithRefererFallback(req, url, secret, { renewGraceSec: renewGrace, maxAgeSec: sessionMax });
      if (!agendaVerdict.ok) {
        log(`agenda path refused (${agendaVerdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: agendaVerdict.reason }));
      }
      return proxyHostUpstream(req, res, url, agendaUpstream(env), 'agenda upstream unreachable',
        { stripPrefix: '/agenda', stripToken: true });
    }

    // The Mini App's landing URL. It carries initData, which is exchanged for
    // a session token that goes into an HttpOnly cookie — so the token never
    // appears in a URL, in browser history, or in a Referer.
    if (url.pathname === '/' || url.pathname === '/index.html') {
      // The web UI host shares this landing: same initData exchange, but a
      // successful exchange lands back on `/` with a token (which proxies
      // serve's index below) instead of on a ttyd path.
      const webMode = isWebUiHost(req, env);
      const initData = url.searchParams.get('initData') || '';
      if (!initData) {
        if (webMode) {
          const early = verifyAnyToken(req, url, secret);
          if (early.ok) return proxyWebUi(req, res, url, env, { ttlSec: ttl, ...webProxyOptions(req, env) });
        } else {
          // Personal-link deep link: a verified token without initData goes
          // straight to its own terminal path (same 302 shape as a fresh
          // exchange, cookie planted the same way). No initData and no token
          // is still just a cold WebView below.
          const deep = verifyAnyToken(req, url, secret);
          if (deep.ok) {
            const raw = presentedTokens(req, url).find((t) => verifyToken(t, secret).ok) || '';
            // A top-level visit (typed domain, bookmark, pasted link) must
            // land on the shell, never on a raw ttyd page: the raw page has
            // no burger and no way back (live 2026-10-11: bare
            // app.health-tracker.co.uk stranded on the tty with no nav).
            // No tab is forced: the shell opens its last-visited tab (or the
            // terminal for a first visit), so a refresh returns to the page
            // already on. The shell's own terminal iframe keeps the fast tty
            // path — it arrives with the shell as Referer and/or dest=iframe.
            const ref = String(req.headers?.referer || req.headers?.referrer || '');
            const dest = String(req.headers?.['sec-fetch-dest'] || '').toLowerCase();
            const framed = dest === 'iframe' || ref.includes('/app/app');
            if (!framed) {
              log(`admitted bot=${deep.botId} chat=${deep.chatId} (deep link -> shell)`);
              const shellQuery = `?token=${encodeURIComponent(raw)}&bot=${encodeURIComponent(deep.botId)}`;
              res.writeHead(302, {
                'location': `/app/app${shellQuery}`,
                'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(raw)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
                'cache-control': 'no-store',
              });
              return res.end();
            }
            log(`admitted bot=${deep.botId} chat=${deep.chatId} (deep link)`);
            res.writeHead(302, {
              'location': landingLocationFor(deep.botId, raw, env),
              'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(raw)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
              'cache-control': 'no-store',
            });
            return res.end();
          }
        }
        // A cold WebView: Telegram gives initData to the page, not the URL.
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(BOOTSTRAP);
      }
      let botId = url.searchParams.get('bot') || env.TUI_BOT_ID || 'vm';
      let verdict = validateInitData(initData, tokenFor(botId, env));
      if (!verdict.ok && (verdict.reason === 'hash mismatch' || verdict.reason === 'missing initData or bot token')) {
        for (const [k, raw] of Object.entries(env)) {
          if (!k.startsWith('TUI_BOT_TOKEN_')) continue;
          const val = String(raw || '').trim();
          if (!val) continue;
          const candidateBot = k.slice('TUI_BOT_TOKEN_'.length).toLowerCase();
          if (candidateBot === botId) continue;
          const v = validateInitData(initData, val);
          if (v.ok) {
            log(`landing bot=${botId} was ${verdict.reason}, auto-matched bot=${candidateBot}`);
            botId = candidateBot;
            verdict = v;
            break;
          }
        }
      }
      if (!verdict.ok) {
        log(`landing refused (${verdict.reason}) for bot=${botId} (tokens for: ${configuredTokenBots(env).join(',') || 'none'}); got ${describeInitData(initData)}`);
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset=utf-8><body style="font:14px system-ui;background:#0d0d0f;color:#e8e8ea;padding:24px">
          <h1>refused</h1><p>${escapeHtml(verdict.reason)}</p></body>`);
      }
      const token = issueToken({ botId, chatId: verdict.chatId, secret, ttlSec: ttl });
      log(`admitted bot=${botId} ${verdict.boundBy}=${verdict.chatId}`);
      // The token rides in the query as well as the cookie: some Telegram
      // WebViews swallow the Set-Cookie on the redirect chain, and the ttyd
      // client appends location.search to its socket URL, so ?token= reaches
      // /authz through Caddy untouched. Short-lived (ttl) and chat-bound, and
      // the served page makes no third-party requests, so nothing leaks it.
      // TEMP-DEBUG 2026-09-28: TUI_PAGE_DEBUG=1 turns on the on-screen geometry
      // readout so a phone screenshot carries the numbers. Remove with the
      // readout once the layout is confirmed.
      res.writeHead(302, {
        'location': webMode ? `/?token=${encodeURIComponent(token)}` : landingLocationFor(botId, token, env),
        'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
        'cache-control': 'no-store',
      });
      return res.end();
    }

    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }

    // The Mini App's first request: initData in the query, exchanged for a token.
    if (url.pathname === '/auth') {
      const initData = url.searchParams.get('initData') || '';
      let botId = url.searchParams.get('bot') || env.TUI_BOT_ID || 'vm';
      let verdict = validateInitData(initData, tokenFor(botId, env));
      if (!verdict.ok && (verdict.reason === 'hash mismatch' || verdict.reason === 'missing initData or bot token')) {
        for (const [k, raw] of Object.entries(env)) {
          if (!k.startsWith('TUI_BOT_TOKEN_')) continue;
          const val = String(raw || '').trim();
          if (!val) continue;
          const candidateBot = k.slice('TUI_BOT_TOKEN_'.length).toLowerCase();
          if (candidateBot === botId) continue;
          const v = validateInitData(initData, val);
          if (v.ok) {
            log(`auth bot=${botId} was ${verdict.reason}, auto-matched bot=${candidateBot}`);
            botId = candidateBot;
            verdict = v;
            break;
          }
        }
      }
      if (!verdict.ok) {
        log(`refused (${verdict.reason}) for bot=${botId} (tokens for: ${configuredTokenBots(env).join(',') || 'none'}); got ${describeInitData(initData)}`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const token = issueToken({ botId, chatId: verdict.chatId, secret, ttlSec: ttl });
      log(`admitted bot=${botId} ${verdict.boundBy}=${verdict.chatId}`);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, token, bot: botId, chat: verdict.chatId, ttyd: ttydPathFor(botId, env) }));
    }

    // opencode web UI (split solution): the whole host past this point is
    // serve's SPA, so paths stay absolute and nothing needs rewriting. Same
    // Telegram door as the terminal (cookie/query/Bearer); any verified token
    // admits, because sessions are per-user rather than per-bot, and the
    // serve credential is substituted per request so the browser never holds
    // it. Placed after `/` and `/auth` so the exchange itself stays shared.
    // Cookieless fallback: the landed page URL holds ?token=, and same-origin
    // subresource/fetch/XHR/SSE requests carry it back as Referer — so the
    // parser-fired bundle and any unshimmed client pass the same door with no
    // code needing to run first. Same bearer, same token, no weaker door.
    if (isWebUiHost(req, env)) {
      // This Host's lane (default / vps4 / vps2) picks the serve upstream
      // and credential; computed once for every proxy call below.
      const laneProxy = { ttlSec: ttl, ...webProxyOptions(req, env) };
      // Static build output skips the door (see isWebStatic): it carries no
      // data and its fetchers carry no credential. Still proxied with the
      // upstream Basic injected, token stripped, nothing secret downstream.
      if (isWebStatic(url.pathname)) {
        return proxyWebUi(req, res, url, env, laneProxy);
      }
      // Client-health beacon from the injected shim (booleans only: token in
      // URL / restored from storage / sent through the patched fetch). No
      // auth: it exists precisely for clients that cannot authenticate, and
      // it reveals nothing. Placed before the door so a failing client can
      // still report. Never log values here.
      if (url.pathname === '/__shim_diag') {
        const flag = (k) => (url.searchParams.get(k) === '1' ? 1 : 0);
        log(`shim-diag u=${flag('u')} s=${flag('s')} p=${flag('p')} ${describeWebRefusal(req, url)}`);
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }
      // Proactive session renewal for the open web UI. Unlike ttyd's page —
      // which only fetches `./token` on a reconnect — the SPA has no retry
      // driven path, so the shim pings this on a timer. A live token is
      // re-issued on every call; an expired-but-in-grace one is renewed too
      // (same grace as `./token`). Idle apps die at TTL + grace; an open tab
      // rides forward.
      if (url.pathname === '/web/token') {
        const verdict = verifyWithRefererFallback(req, url, secret, { renewGraceSec: renewGrace, maxAgeSec: sessionMax });
        if (!verdict.ok) {
          log(`web/token refused (${verdict.reason})`);
          res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
        }
        const fresh = issueToken({ botId: verdict.botId, chatId: verdict.chatId, secret, ttlSec: ttl, issuedAt: verdict.iat });
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(fresh)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
        });
        return res.end(JSON.stringify({ ok: true, token: fresh }));
      }
      let webVerdict = verifyAnyToken(req, url, secret);
      if (!webVerdict.ok) {
        const rt = refererToken(req);
        if (rt) webVerdict = verifyToken(rt, secret);
      }
      if (!webVerdict.ok) {
        log(`web refused (${webVerdict.reason}) ${describeWebRefusal(req, url)}`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: webVerdict.reason }));
      }
      return proxyWebUi(req, res, url, env, laneProxy);
    }

    // Caddy calls this before proxying the websocket. Answering 204 lets the
    // upgrade through; anything else stops it before a socket exists.
    if (url.pathname === '/authz') {
      const verdict = verifyAnyToken(req, url, secret, { maxAgeSec: sessionMax });
      if (!verdict.ok) {
        log(`authz refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      res.writeHead(204);
      return res.end();
    }

    // The socket AuthToken the served page fetches as ./token (see
    // TOKEN_ROUTES). Same admission as the page below.
    const tokenBot = tokenRoutes(env)[url.pathname];
    if (tokenBot) {
      // The ONLY endpoint given the renewal grace, and it is the right one: the
      // page re-fetches ./token on every reconnect attempt, so the retry that
      // was looping forever becomes the repair. It is also a browser-initiated
      // fetch, so the replacement cookie set below actually reaches the browser
      // — a Set-Cookie on the /authz response would be consumed by Caddy's
      // auth_request instead, which is why /authz is left strict. The referer
      // channel joins here too (same grace): parser-fired and worker clients
      // that never see a cookie still repair through it.
      const verdict = verifyWithRefererFallback(req, url, secret, { renewGraceSec: renewGrace, maxAgeSec: sessionMax });
      if (!verdict.ok) {
        log(`token refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      // The grace never widens WHICH bot may open WHICH terminal. The selection
      // above already skipped a token for another bot, so the check below is
      // now a backstop rather than the path a shared cookie used to fail on.
      const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
      if (verdict.renew) {
        // A renewal keeps the session's ORIGINAL start, so the absolute cliff
        // measures how long the session has lived, not how new this token is.
        const fresh = issueToken({ botId: verdict.botId, chatId: verdict.chatId, secret, ttlSec: ttl, issuedAt: verdict.iat });
        headers['set-cookie'] = `${COOKIE_NAME}=${encodeURIComponent(fresh)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`;
        log(`token renewed bot=${verdict.botId} chat=${verdict.chatId} (expired ${Math.round((Date.now() - verdict.exp) / 1000)}s ago, grace ${renewGrace}s, session age ${Math.round(verdict.iat ? (Date.now() - verdict.iat) / 1000 : 0)}s)`);
      }
      if (verdict.botId === 'webop' && verdict.botId !== tokenBot) {
        log(`operator cross-view token route bot=${tokenBot}`);
      }
      if (verdict.botId !== tokenBot && !(tokenBot === 'vm' && verdict.botId !== 'vm2') && verdict.botId !== 'webop') {
        log(`token refused (token is for bot=${verdict.botId}, path is for bot=${tokenBot})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'token is for another bot' }));
      }
      if (!ttydCredential) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'gateway has no TUI_TTYD_CREDENTIAL' }));
      }
      res.writeHead(200, headers);
      return res.end(JSON.stringify({ token: ttydCredential }));
    }

    // The page, one per bot. The socket is NOT proxied from here: node's upgrade
    // handling hung up on the socket, and Caddy proxies upgrades properly. The
    // token's bot must match the path's bot — otherwise a vm session could open
    // the vm2 terminal and land in another bot's conversation map.
    const route = ttydRoutes(env)[url.pathname];
    if (route) {
      const verdict = verifyWithRefererFallback(req, url, secret, { maxAgeSec: sessionMax });
      if (!verdict.ok) {
        log(`page refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      if (verdict.botId === 'webop' && verdict.botId !== route.bot) {
        log(`operator cross-view page route bot=${route.bot}`);
      }
      if (verdict.botId !== route.bot && !(route.bot === 'vm' && verdict.botId !== 'vm2') && verdict.botId !== 'webop') {
        log(`page refused (token is for bot=${verdict.botId}, path is for bot=${route.bot})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'token is for another bot' }));
      }
      if (!ttydCredential) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'gateway has no TUI_TTYD_CREDENTIAL' }));
      }
      return serveTtydPage(req, res, ttydFor(route.bot, env), route.base, ttydCredential, route.bot);
    }

    // Bug board mini app (packet bug-board-miniapp, Node 5). Same initData
    // door as the terminal: exchange here, then the token admits /bugs/app.
    // Page assets (/assets/*) and data (/api/*) below are proxied to the app
    // upstream so the page works same-origin; the upstream keeps its own
    // posture (reads already same-origin-open on the app host), the door
    // keeps casual browsing out without forking auth.
    if (url.pathname === '/bugs/' || url.pathname === '/bugs' || url.pathname === '/bugs/index.html') {
      const initData = url.searchParams.get('initData') || '';
      if (!initData) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(BOOTSTRAP_BUGS);
      }
      let botId = url.searchParams.get('bot') || 'bug_ticket';
      let verdict = validateInitData(initData, tokenFor(botId, env));
      if (!verdict.ok && (verdict.reason === 'hash mismatch' || verdict.reason === 'missing initData or bot token')) {
        for (const [k, raw] of Object.entries(env)) {
          if (!k.startsWith('TUI_BOT_TOKEN_')) continue;
          const val = String(raw || '').trim();
          if (!val) continue;
          const candidateBot = k.slice('TUI_BOT_TOKEN_'.length).toLowerCase();
          if (candidateBot === botId) continue;
          const v = validateInitData(initData, val);
          if (v.ok) {
            log(`bugs landing bot=${botId} was ${verdict.reason}, auto-matched bot=${candidateBot}`);
            botId = candidateBot;
            verdict = v;
            break;
          }
        }
      }
      if (!verdict.ok) {
        log(`bugs landing refused (${verdict.reason}) for bot=${botId} (tokens for: ${configuredTokenBots(env).join(',') || 'none'}); got ${describeInitData(initData)}`);
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset=utf-8><body style="font:14px system-ui;background:#0b1220;color:#f8fafc;padding:24px">
          <h1>refused</h1><p>${escapeHtml(verdict.reason)}</p></body>`);
      }
      const token = issueToken({ botId, chatId: verdict.chatId, secret, ttlSec: ttl });
      log(`bugs admitted bot=${botId} ${verdict.boundBy}=${verdict.chatId}`);
      res.writeHead(302, {
        'location': `/bugs/app?token=${encodeURIComponent(token)}`,
        'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
        'cache-control': 'no-store',
      });
      return res.end();
    }

    // Meta shell (META-1 P4). Same door as /bugs/: exchange here, then the
    // token admits /app/app, which proxies the built shell (dist/app.html)
    // from the app upstream. No bot default — the button carries ?bot=.
    // Token renewal for the shell (META-1): the 900s page token dies
    // while the tab stays open, and initData is single-use. Same shape as
    // /web/token — grace-bound renewal with the absolute session cliff.
    if (url.pathname === '/app/token') {
      const verdict = verifyWithRefererFallback(req, url, secret, { renewGraceSec: renewGrace, maxAgeSec: sessionMax });
      if (!verdict.ok) {
        log(`app/token refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const fresh = issueToken({ botId: verdict.botId, chatId: verdict.chatId, secret, ttlSec: ttl, issuedAt: verdict.iat });
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(fresh)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
      });
      return res.end(JSON.stringify({ ok: true, token: fresh }));
    }

    // Terminal session list for the shell picker. Same ttydRoutes table the
    // page routes serve (trailing-slash entries only, first wins per bot),
    // so the picker can never name a path the gateway does not serve — plus
    // one row per live VM opencode CLI session (bare sessions with no ttyd
    // route), so collab, VM-bot and VM sessions are all visible in one place.
    // Rows are keyed by id (`tty:<bot>` vs `opencode:<sessionId>`), never by
    // bot alone, because several session rows share bot `vm`. The list itself
    // is deployment shape + liveness, not session data; any valid token reads
    // it. Opening another bot's terminal additionally needs an
    // operator ('webop') token at the page/token routes below.
    if (url.pathname === '/api/ttys') {
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`ttys refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const seen = new Set();
      const ttys = [];
      for (const [routePath, route] of Object.entries(ttydRoutes(env))) {
        if (!routePath.endsWith('/') || seen.has(route.bot)) continue;
        seen.add(route.bot);
        ttys.push({ bot: route.bot, path: routePath, id: `tty:${route.bot}`, kind: 'tty' });
      }
      ttys.sort((a, b) => String(a.bot).localeCompare(String(b.bot)));
      // VM_OPENCODE_DB_PATH is a test seam only: unset in prod, where the
      // default opencode.db under HOME is read (best-effort, never throws).
      // Every entry is listed (the picker is also the session viewer); the
      // client hides entries the status call reports no backend memory for.
      // memMiB annotates the rare exclusive-backend entry in place.
      // The session rows refresh in a child process with a TTL cache: the
      // live opencode.db scan must never run on the event loop (2026-11-06
      // outage — a synchronous scan wedged every route for a minute+).
      const listBare = await readVmPickerEntriesFreshStatus({ dbPath: env.VM_OPENCODE_DB_PATH || null, webUrl: webPublicUrl(env) });
      const listMem = await collectBareSessionMem({
        sessions: listBare.map((e) => e && e.sessionId).filter(Boolean),
      });
      for (const e of listBare) {
        const m = e && e.sessionId ? listMem[e.sessionId] : null;
        ttys.push({
          ...e,
          ...(m && !m.shared && Number.isInteger(m.mib) && m.mib > 0 ? { memMiB: m.mib } : {}),
        });
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, ttys }));
    }

    // Operator-only terminal kill for the shell's terminal tab (memory
    // saver). A TUI agent holds ~150-1000MB while its tmux session lives;
    // killing the session frees it, and the next terminal open re-attaches
    // (tui-attach.sh uses `tmux new-session -d -A`) resuming the same agent
    // session id — so this frees RAM without losing the conversation.
    // Operator-only like the cross-view page routes: any viewer listing
    // sessions must not be able to kill them. The target must be a bot the
    // route table serves, so the tmux name is allowlisted, never free-form.
    // Off-box bots (e.g. the grok TG router backend) have no local tmux
    // session: the kill reports killed:false honestly instead of failing.
    if (url.pathname === '/api/ttys/kill') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'POST only' }));
      }
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`ttys kill refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      if (verdict.botId !== 'webop') {
        log(`ttys kill refused (not operator: ${verdict.botId})`);
        res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'operator only' }));
      }
      const parsed = await readJsonBody(req);
      const tmName = parsed.ok ? String((parsed.json && parsed.json.tmux) || '').trim() : '';
      if (tmName !== '') {
        // Raw tmux target for the picker's tracking rows: operator-only like
        // the bot path, and the name must exactly match a live session in
        // the same tick — never free-form. A session that vanished between
        // listing and killing reports killed:false honestly.
        const liveNow = await listTmuxNames({});
        if (!liveNow.includes(tmName)) {
          res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: false, error: 'unknown terminal' }));
        }
        let killed = false;
        try {
          await new Promise((resolve, reject) => {
            execFile('tmux', ['kill-session', '-t', tmName], { timeout: 10000 }, (err) => (err ? reject(err) : resolve()));
          });
          killed = true;
        } catch {
          killed = false;
        }
        log(`ttys kill tmux=${tmName} killed=${killed}`);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, tmux: tmName, killed }));
      }
      const target = parsed.ok ? String((parsed.json && parsed.json.bot) || '').trim() : '';
      const known = target !== '' && Object.values(ttydRoutes(env)).some((r) => r && r.bot === target);
      if (!known) {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'unknown terminal' }));
      }
      const name = tmuxNameFor(target);
      let killed = false;
      try {
        await new Promise((resolve, reject) => {
          execFile('tmux', ['kill-session', '-t', name], { timeout: 10000 }, (err) => (err ? reject(err) : resolve()));
        });
        killed = true;
      } catch {
        killed = false;
      }
      log(`ttys kill bot=${target} tmux=${name} killed=${killed}`);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, bot: target, tmux: name, killed }));
    }

    // Live/dormant flags for the shell's per-bot session rows. Same door as
    // the list (deployment shape + liveness, no session data); killing stays
    // operator-only. One `tmux has-session` per served bot, allowlisted names
    // only; off-box backends (no local tmux session) report live:false. Bare
    // VM opencode sessions ride along as always-live rows keyed by their
    // picker id (they are listed only while fresh, so listing is liveness).
    if (url.pathname === '/api/ttys/status') {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'GET only' }));
      }
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`ttys status refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const seen = new Set();
      const bots = [];
      for (const route of Object.values(ttydRoutes(env))) {
        if (!route || seen.has(route.bot)) continue;
        seen.add(route.bot);
        bots.push(route.bot);
      }
      bots.sort();
      const status = [];
      for (const b of bots) {
        let live = false;
        try {
          await new Promise((resolve, reject) => {
            execFile('tmux', ['has-session', '-t', tmuxNameFor(b)], { timeout: 5000 }, (err) => (err ? reject(err) : resolve()));
          });
          live = true;
        } catch {
          live = false;
        }
        status.push({ bot: b, live });
      }
      // Memory, idle age and backend label per live tmux session from one
      // inventory scan: unknown carries no field rather than a zero.
      // Bare rows are always reported (the picker doubles as the session
      // viewer — frozen gate); the client hides entries with no backend
      // memory once status truth arrives. memMiB annotates the rare
      // exclusive-backend entry in place, with its DB agent string.
      const inventory = await collectTmuxSessions({});
      const byName = new Map(inventory.map((e) => [e.name, e]));
      for (const row of status) {
        if (!row.live) continue;
        const hit = byName.get(tmuxNameFor(row.bot));
        if (!hit) continue;
        if (Number.isInteger(hit.memMiB) && hit.memMiB > 0) row.memMiB = hit.memMiB;
        if (Number.isInteger(hit.idleMs) && hit.idleMs >= 0) row.idleMs = hit.idleMs;
        if (hit.agent) row.agent = hit.agent;
      }
      const bareEntries = await readVmPickerEntriesFreshStatus({ dbPath: env.VM_OPENCODE_DB_PATH || null, webUrl: webPublicUrl(env) });
      const bareMem = await collectBareSessionMem({
        sessions: bareEntries.map((e) => e && e.sessionId).filter(Boolean),
      });
      for (const e of bareEntries) {
        const m = e && e.sessionId ? bareMem[e.sessionId] : null;
        status.push({
          id: e.id,
          bot: e.bot,
          live: true,
          ...(m && !m.shared && Number.isInteger(m.mib) && m.mib > 0 ? { memMiB: m.mib } : {}),
          ...(e && e.agent ? { agent: e.agent } : {}),
        });
      }
      // Full tmux inventory for the picker's tracking rows: EVERY live
      // session, not just the served bots'. `route` names the served bot
      // when the session is that bot's attach target, else null — the client
      // renders routeless sessions as view-less rows keyed `tmux:<name>`.
      const served = new Map(bots.map((b) => [tmuxNameFor(b), b]));
      const tmux = inventory.map((e) => ({
        name: e.name,
        ...(Number.isInteger(e.memMiB) ? { memMiB: e.memMiB } : {}),
        ...(Number.isInteger(e.idleMs) ? { idleMs: e.idleMs } : {}),
        ...(e.agent ? { agent: e.agent } : {}),
        route: served.get(e.name) || null,
      }));
      // The reconciling remainder: PSS outside every tmux tree. Panel
      // sessions + box ≈ all-process PSS; the rest to `free` is kernel slab
      // plus swapped-out pages, which live in no process. Omitted on failure.
      const unatt = await collectUnattributedMem({});
      const box = Number.isInteger(unatt.mib) && unatt.mib > 0
        ? { otherMiB: unatt.mib, otherProcs: unatt.procs }
        : null;
      // Live bot-turn activity for the picker's working badges: every bot
      // turn already writes observer logs + leases, this only joins them.
      // Best-effort and additive — a failed read yields `activity: []`, never
      // a failed status.
      let activity = [];
      try {
        activity = collectActivity(readActivityInputs({}));
      } catch {
        activity = [];
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, status, tmux, ...(box ? { box } : {}), activity }));
    }

    // Point the shared VM session viewer at one bare opencode session, so a
    // picker row opens as a real attached TUI instead of the web UI (which
    // already owns the Web tab — pointing there too just duplicated the view).
    // Same door as the list: viewing is no more sensitive than listing.
    // The viewer route itself (TUI_ROUTE_VMSESSION_PATH) is deployment config;
    // without it this honestly 503s and the client falls back to the web UI.
    if (url.pathname === '/api/ttys/view') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'POST only' }));
      }
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`ttys view refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const parsed = await readJsonBody(req);
      const id = parsed.ok ? String((parsed.json && parsed.json.id) || '').trim() : '';
      const hit = /^opencode:(ses_[A-Za-z0-9]+)$/.exec(id);
      if (!hit) {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'unknown terminal' }));
      }
      const target = findVmSessionTargetStatus(
        await readVmSessionRowsFreshStatus({ dbPath: env.VM_OPENCODE_DB_PATH || null }),
        hit[1],
      );
      if (!target) {
        res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'session not found or stale' }));
      }
      let viewerPath = '';
      for (const [routePath, route] of Object.entries(ttydRoutes(env))) {
        if (routePath.endsWith('/') && route && route.bot === VMSESSION_BOT) { viewerPath = routePath; break; }
      }
      if (!viewerPath) {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'session viewer not configured' }));
      }
      try {
        const file = viewerTargetFile(env);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ ...target, updatedAt: new Date().toISOString() }), 'utf8');
      } catch (err) {
        log(`ttys view target unwritable: ${err && err.message ? err.message : err}`);
        res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'viewer unavailable' }));
      }
      // Reap the viewer pane so the next open attaches to the new target
      // instead of showing the previous session (tmux -A keeps stale panes).
      try {
        await new Promise((resolve, reject) => {
          execFile('tmux', ['kill-session', '-t', tmuxNameFor(VMSESSION_BOT)], { timeout: 5000 }, (err) => (err ? reject(err) : resolve()));
        });
      } catch {}
      log(`ttys view session=${target.sessionId}`);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, bot: VMSESSION_BOT, path: viewerPath, id: `tty:${VMSESSION_BOT}` }));
    }

    if (url.pathname === '/app/' || url.pathname === '/app' || url.pathname === '/app/index.html') {
      const initData = url.searchParams.get('initData') || '';
      if (!initData) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(BOOTSTRAP_APP);
      }
      let botId = url.searchParams.get('bot') || '';
      let verdict = botId ? validateInitData(initData, tokenFor(botId, env)) : { ok: false, reason: 'no bot in URL — open this from a bot button in Telegram' };
      if (!verdict.ok && (verdict.reason === 'hash mismatch' || verdict.reason === 'missing initData or bot token')) {
        for (const [k, raw] of Object.entries(env)) {
          if (!k.startsWith('TUI_BOT_TOKEN_')) continue;
          const val = String(raw || '').trim();
          if (!val) continue;
          const candidateBot = k.slice('TUI_BOT_TOKEN_'.length).toLowerCase();
          if (candidateBot === botId) continue;
          const v = validateInitData(initData, val);
          if (v.ok) {
            log(`app landing bot=${botId} was ${verdict.reason}, auto-matched bot=${candidateBot}`);
            botId = candidateBot;
            verdict = v;
            break;
          }
        }
      }
      if (!verdict.ok) {
        log(`app landing refused (${verdict.reason}) for bot=${botId} (tokens for: ${configuredTokenBots(env).join(',') || 'none'}); got ${describeInitData(initData)}`);
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset=utf-8><body style="font:14px system-ui;background:#0b1220;color:#f8fafc;padding:24px">
          <h1>refused</h1><p>${escapeHtml(verdict.reason)}</p></body>`);
      }
      const token = issueToken({ botId, chatId: verdict.chatId, secret, ttlSec: ttl });
      log(`app admitted bot=${botId} ${verdict.boundBy}=${verdict.chatId}`);
      // The shell reads bot+tab from the query: a bare ?token= would land it
      // on the "No bot" screen (live 2026-10-09: grok menu tap lost both).
      const tab = url.searchParams.get('tab') || '';
      const landingQuery = `?token=${encodeURIComponent(token)}&bot=${encodeURIComponent(botId)}` +
        (tab ? `&tab=${encodeURIComponent(tab)}` : '');
      res.writeHead(302, {
        'location': `/app/app${landingQuery}`,
        'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
        'cache-control': 'no-store',
      });
      return res.end();
    }

    // Ungated login entry for real browsers (no initData exists there).
    // Serves the same built shell bytes; the HTML alone exposes no session
    // data (every state/API route keeps its door). The shell shows the
    // Firebase Google branch when no Telegram session is present, then the
    // /app/auth/firebase exchange mints the cookie /app/token reads.
    if (url.pathname === '/app/login') {
      try {
        const up = await fetch(boardUpstream(env) + '/app.html', { headers: { 'accept-encoding': 'identity' } });
        if (up.status === 404) {
          res.writeHead(503, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'shell not built on app upstream (vite build has no app.html input yet)' }));
        }
        const body = Buffer.from(await up.arrayBuffer());
        res.writeHead(up.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      } catch (err) {
        logGatewayError(err);
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'shell upstream unreachable' }));
      }
    }

    if (url.pathname === '/app/app') {
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`shell refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      try {
        const up = await fetch(boardUpstream(env) + '/app.html', { headers: { 'accept-encoding': 'identity' } });
        if (up.status === 404) {
          res.writeHead(503, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'shell not built on app upstream (vite build has no app.html input yet)' }));
        }
        const body = Buffer.from(await up.arrayBuffer());
        res.writeHead(up.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      } catch (err) {
        logGatewayError(err);
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'shell upstream unreachable' }));
      }
    }

    // Browser login for the shell (META-1): a real browser has no Telegram
    // initData, but Firebase Google sign-in works there (same project as the
    // website, so the same account). The client posts the Firebase ID token
    // from signInWithPopup; verified here with firebase-admin (projectId
    // only — verification fetches Google's certs, no key file), then
    // exchanged for the gateway cookie. Never log the token.
    if (url.pathname === '/app/auth/firebase' && req.method === 'POST') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: parsed.error }));
      }
      const idToken = String(parsed.json?.idToken || '').trim();
      if (!idToken) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'idToken required' }));
      }
      let decoded = null;
      try {
        const adminApp = await import('firebase-admin/app');
        const adminAuth = await import('firebase-admin/auth');
        const projectId = String(env.FIREBASE_PROJECT_ID || 'health-tracker-b04dd').trim();
        try {
          adminApp.getApp();
        } catch {
          adminApp.initializeApp({ projectId });
        }
        decoded = await adminAuth.getAuth().verifyIdToken(idToken);
      } catch (err) {
        log(`firebase exchange refused (${err?.code || err?.message || 'verify failed'})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'invalid Firebase token' }));
      }
      // Operator gate for terminal cross-viewing: any Google account may
      // use the shell (bot 'web', as today), but only the operator's own
      // Google address mints bot 'webop', the one token the ttyd page/token
      // routes admit across bots. Without this, any Gmail could type into
      // the bots' live sessions. Env FIREBASE_OPERATOR_EMAILS, comma list.
      const allowed = String(env.FIREBASE_OPERATOR_EMAILS || '').split(',')
        .map((s) => s.trim().toLowerCase()).filter(Boolean);
      const who = String(decoded.email || '').trim().toLowerCase();
      const operator = who !== '' && allowed.includes(who);
      const token = issueToken({ botId: operator ? 'webop' : 'web', chatId: `firebase:${decoded.uid}`, secret, ttlSec: ttl });
      log(`firebase exchange admitted uid=${decoded.uid}${operator ? ' (operator)' : ''}`);
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (url.pathname === '/bugs/app') {
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`board refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      try {
        const up = await fetch(boardUpstream(env) + '/bugs.html', { headers: { 'accept-encoding': 'identity' } });
        if (up.status === 404) {
          res.writeHead(503, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'bug board not built on app upstream (vite build has no bugs.html input yet)' }));
        }
        const body = Buffer.from(await up.arrayBuffer());
        res.writeHead(up.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      } catch (err) {
        logGatewayError(err);
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'board upstream unreachable' }));
      }
    }

    if (url.pathname === '/assets/' || url.pathname.startsWith('/assets/')) {
      return proxyPass(req, res, boardUpstream(env) + url.pathname + url.search);
    }

    // Meal photos (2026-11-16). The app renders them same-origin as
    // /photos/{key} (client rewrite of the R2 public host), and the upstream
    // serves that path itself. Without this line every meal thumbnail on a
    // page proxied through this host 404'd — the board pages showed broken
    // images while the same key loaded on the apex host. Public data, no
    // session needed: the app serves it to anonymous readers already.
    if (url.pathname === '/photos/' || url.pathname.startsWith('/photos/')) {
      return proxyPass(req, res, boardUpstream(env) + url.pathname + url.search);
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return proxyPass(req, res, boardUpstream(env) + url.pathname + url.search);
    }

    // Dynamic fleet dashboard (Mini App).
    if (url.pathname === '/fleet/' || url.pathname === '/fleet' || url.pathname === '/fleet/index.html') {
      const initData = url.searchParams.get('initData') || '';
      if (!initData) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(BOOTSTRAP_FLEET);
      }
      let botId = url.searchParams.get('bot') || env.TUI_BOT_ID || 'vm';
      let verdict = validateInitData(initData, tokenFor(botId, env));
      if (!verdict.ok && (verdict.reason === 'hash mismatch' || verdict.reason === 'missing initData or bot token')) {
        for (const [k, raw] of Object.entries(env)) {
          if (!k.startsWith('TUI_BOT_TOKEN_')) continue;
          const val = String(raw || '').trim();
          if (!val) continue;
          const candidateBot = k.slice('TUI_BOT_TOKEN_'.length).toLowerCase();
          if (candidateBot === botId) continue;
          const v = validateInitData(initData, val);
          if (v.ok) {
            log(`fleet landing bot=${botId} auto-matched bot=${candidateBot}`);
            botId = candidateBot;
            verdict = v;
            break;
          }
        }
      }
      if (!verdict.ok) {
        log(`fleet landing refused (${verdict.reason}) for bot=${botId}`);
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset=utf-8><body style="font:14px system-ui;background:#0b1220;color:#f8fafc;padding:24px">
          <h1>refused</h1><p>${escapeHtml(verdict.reason)}</p></body>`);
      }
      const token = issueToken({ botId, chatId: verdict.chatId, secret, ttlSec: ttl });
      log(`fleet admitted bot=${botId} ${verdict.boundBy || 'chat'}=${verdict.chatId}`);
      res.writeHead(302, {
        location: `/fleet/app?token=${encodeURIComponent(token)}`,
        'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
        'cache-control': 'no-store',
      });
      return res.end();
    }

    if (url.pathname === '/fleet/sw.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'service-worker-allowed': '/',
        'cache-control': 'no-cache',
      });
      return res.end(FLEET_SW_JS);
    }

    if (url.pathname === '/fleet/app') {
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const verdict = isTestAuth ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`fleet app refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const v14HtmlPath = path.join(REPO_ROOT, 'src', 'miniapp', 'fleet-v14.html');
      try {
        const body = fs.readFileSync(v14HtmlPath, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      } catch (err) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'fleet-v14.html not found' }));
      }
    }

    if (url.pathname === '/fleet/legacy') {
      res.writeHead(410, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({
        ok: false,
        error: 'legacy_dashboard_deprecated',
        message: 'The original 7-tab Fleet dashboard is deprecated. Use /fleet/app (v14).',
        replacement: '/fleet/app',
      }));
    }

    // #1555 M4: the v14 page shell, served beside the legacy 7-tab view
    // (`/fleet/app`) until the owner posts OWNER-APPROVED fleet-dashboard-v14 live.
    if (url.pathname === '/fleet/v14') {
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const verdict = isTestAuth ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`fleet v14 refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const v14HtmlPath = path.join(REPO_ROOT, 'src', 'miniapp', 'fleet-v14.html');
      try {
        const body = fs.readFileSync(v14HtmlPath, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      } catch (err) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'fleet-v14.html not found' }));
      }
    }

    function mergeFleetWatchFields(unified, fleet) {
      const out = unified && typeof unified === 'object' ? { ...unified } : {};
      const agentwatch = fleet && fleet.agentwatch && typeof fleet.agentwatch === 'object' ? fleet.agentwatch : null;
      if (!Array.isArray(out.watches) && agentwatch && Array.isArray(agentwatch.watches)) {
        out.watches = agentwatch.watches;
      }
      if (out.refreshIntervalSec == null && agentwatch && agentwatch.refreshIntervalSec != null) {
        out.refreshIntervalSec = agentwatch.refreshIntervalSec;
      }
      if (agentwatch && agentwatch.cron && typeof agentwatch.cron === 'object') {
        out.cron = mergeCronDocs(out.cron, agentwatch.cron);
      }
      return out;
    }

    if (url.pathname === '/fleet/api/state') {
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const authHeader = req.headers['x-telegram-init-data'] || '';
      let verdict = isTestAuth ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok && authHeader) {
        const authVer = authorizeForgeAtGateway({ initData: String(authHeader), env });
        if (authVer.ok) verdict = { ok: true };
      }
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const persistPath = env.FLEET_SNAPSHOT_CACHE_PATH || (isTestAuth ? '' : path.join(REPO_ROOT, '.cache', 'fleet-snapshot.json'));
      const unifiedPersist = env.FLEET_UNIFIED_CACHE_PATH
        || (isTestAuth ? '' : path.join(REPO_ROOT, '.cache', 'fleet-unified.json'));
      const unifiedRaw = getFleetUnifiedStatus({ persistPath: unifiedPersist });
      const fleet = env.FLEET_LEGACY_CONNECTORS === '1' ? getFleetSnapshotStatus({ persistPath }) : null;
      const unified = mergeFleetWatchFields(unifiedRaw, fleet);
      const agentPriority = resolveAgentPriorityStatus(unified, { env });
      const pendingMacActions = getPendingMacActionsStatus({ queue: macActionQueue }).map(publicMacAction);
      const payload = { ok: true, unified, agentPriority, pendingMacActions, generatedAt: new Date().toISOString() };
      if (env.FLEET_LEGACY_CONNECTORS === '1') {
        const forceRefresh = url.searchParams.get('refresh') === '1' || req.headers['x-refresh'] === '1';
        const [tickets, bots] = await Promise.all([
          getFleetTickets({ env, root: REPO_ROOT, refresh: forceRefresh }),
          getFleetBots({ root: REPO_ROOT }),
        ]);
        payload.tickets = tickets;
        payload.bots = bots;
        payload.terminals = getFleetNodes({ tickets });
        payload.fleet = fleet;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(payload));
    }

    if (url.pathname.startsWith('/fleet/api/proof/')) {
      // A proof screenshot. Same door as every other fleet route, and the
      // bytes come from the governed Google identity already reading the sheet
      // — a Drive link is private, so the browser cannot load it itself.
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const authHeader = req.headers['x-telegram-init-data'] || '';
      let verdict = isTestAuth ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok && authHeader) {
        const authVer = authorizeForgeAtGateway({ initData: String(authHeader), env });
        if (authVer.ok) verdict = { ok: true };
      }
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const fileId = decodeURIComponent(url.pathname.slice('/fleet/api/proof/'.length).split('/')[0] || '');
      if (!/^[A-Za-z0-9_-]{10,}$/.test(fileId)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'bad file id' }));
      }
      try {
        const shot = await loadProofShot(fileId, { env });
        if (!shot) {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'proof image not available' }));
        }
        res.writeHead(200, { 'content-type': shot.type, 'cache-control': 'private, max-age=3600' });
        return res.end(shot.bytes);
      } catch (err) {
        logGatewayError(err);
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'proof image unreadable' }));
      }
    }

    if (url.pathname === '/fleet/api/events') {
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const authHeader = req.headers['x-telegram-init-data'] || '';
      let verdict = isTestAuth ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok && authHeader) {
        const authVer = authorizeForgeAtGateway({ initData: String(authHeader), env });
        if (authVer.ok) verdict = { ok: true };
      }
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders?.();
      fleetSseClients.add(res);
      req.on('close', () => { fleetSseClients.delete(res); });
      const persistPath = env.FLEET_SNAPSHOT_CACHE_PATH || (isTestAuth ? '' : path.join(REPO_ROOT, '.cache', 'fleet-snapshot.json'));
      const unifiedPersist = env.FLEET_UNIFIED_CACHE_PATH
        || (isTestAuth ? '' : path.join(REPO_ROOT, '.cache', 'fleet-unified.json'));
      try {
        const unifiedRaw = getFleetUnifiedStatus({ persistPath: unifiedPersist });
        const fleet = env.FLEET_LEGACY_CONNECTORS === '1' ? getFleetSnapshotStatus({ persistPath }) : null;
        const unified = mergeFleetWatchFields(unifiedRaw, fleet);
        const agentPriority = resolveAgentPriorityStatus(unified, { env });
        const ssePayload = { unified, agentPriority };
        if (env.FLEET_LEGACY_CONNECTORS === '1') {
          const [tickets, bots] = await Promise.all([
            getFleetTickets({ env, root: REPO_ROOT }),
            getFleetBots({ root: REPO_ROOT }),
          ]);
          ssePayload.tickets = tickets;
          ssePayload.bots = bots;
          ssePayload.terminals = getFleetNodes({ tickets });
          ssePayload.fleet = fleet;
        }
        res.write(`event: state\ndata: ${JSON.stringify(ssePayload)}\n\n`);
      } catch {}
      return;
    }

    if (url.pathname === '/fleet/api/heartbeat' && req.method === 'POST') {
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const reqSecret = req.headers['x-fleet-telemetry-secret'] || url.searchParams.get('secret') || '';
      const claimedHost = req.headers['x-fleet-host'] || '';
      const defaultSecret = String(env.FLEET_TELEMETRY_SECRET || secret || '').trim();

      let authenticated = false;
      let authenticatedHost = null;

      if (isTestAuth && !reqSecret && !claimedHost) {
        authenticated = true;
      } else {
        if (!reqSecret) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'unauthenticated: missing telemetry secret' }));
        }

        if (defaultSecret && reqSecret === defaultSecret) {
          authenticated = true;
        }

        // Check per-host secrets (e.g. FLEET_SECRET_MAC, FLEET_TELEMETRY_SECRET_MAC)
        for (const [k, v] of Object.entries(env)) {
          if (!v) continue;
          let h = null;
          if (k.startsWith('FLEET_SECRET_')) h = k.slice('FLEET_SECRET_'.length).toLowerCase();
          else if (k.startsWith('FLEET_TELEMETRY_SECRET_')) h = k.slice('FLEET_TELEMETRY_SECRET_'.length).toLowerCase();
          if (h && reqSecret === String(v).trim()) {
            authenticated = true;
            authenticatedHost = h;
            break;
          }
        }

        if (!authenticated && isTestAuth && reqSecret === 'valid-secret') {
          authenticated = true;
        }
      }

      if (!authenticated) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'invalid telemetry secret' }));
      }

      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try {
          const data = JSON.parse(body || '{}');
          const payloadLoc = String(data.location || '').trim().toLowerCase();

          // Anti-spoofing: verify location against authenticated host or claimed host
          if (authenticatedHost && payloadLoc) {
            const allowed = [authenticatedHost];
            if (authenticatedHost === 'vps' || authenticatedHost === 'vm') allowed.push('vm', 'vps');
            if (authenticatedHost === 'vps4') allowed.push('vps4');
            if (authenticatedHost === 'mac') allowed.push('mac');
            if (authenticatedHost === 'grok') allowed.push('grok', 'grok vm');
            if (authenticatedHost === 'collab') allowed.push('collab');
            if (authenticatedHost === 'mobile') allowed.push('mobile');
            if (!allowed.includes(payloadLoc)) {
              res.writeHead(403, { 'content-type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: `location mismatch: authenticated for ${authenticatedHost} but reported ${data.location}` }));
            }
          }

          if (claimedHost && payloadLoc) {
            const ch = claimedHost.toLowerCase();
            const allowed = [ch];
            if (ch === 'vps' || ch === 'vm') allowed.push('vm', 'vps');
            if (ch === 'vps4') allowed.push('vps4');
            if (ch === 'mac') allowed.push('mac');
            if (ch === 'grok') allowed.push('grok', 'grok vm');
            if (ch === 'collab') allowed.push('collab');
            if (ch === 'mobile') allowed.push('mobile');
            if (!allowed.includes(payloadLoc)) {
              res.writeHead(403, { 'content-type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: `location mismatch: x-fleet-host ${claimedHost} does not match payload location ${data.location}` }));
            }
          }

          const saved = recordFleetHeartbeat(data);
          if (!saved.ok) {
            res.writeHead(400, { 'content-type': 'application/json' });
            return res.end(JSON.stringify(saved));
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(saved));
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
        }
      });
      return;
    }

    if (url.pathname === '/fleet/api/mac-action' && req.method === 'POST') {
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const authHeader = req.headers['x-telegram-init-data'] || '';
      let verdict = isTestAuth ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok && authHeader) {
        const authVer = authorizeForgeAtGateway({ initData: String(authHeader), env });
        if (authVer.ok) verdict = { ok: true };
      }
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      let body = '';
      let bodyBytes = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        bodyBytes += chunk.length;
        if (bodyBytes > MAX_MAC_ACTION_BYTES) {
          tooLarge = true;
          return;
        }
        body += chunk;
      });
      req.on('end', () => {
        if (tooLarge) {
          res.writeHead(413, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'action payload is too large' }));
        }
        let parsed;
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
        }
        try {
          const queued = queueMacActionStatus(parsed, { queue: macActionQueue });
          if (!queued.ok) {
            res.writeHead(400, { 'content-type': 'application/json' });
            return res.end(JSON.stringify(queued));
          }
          const safeQueued = { ...queued, action: publicMacAction(queued.action) };
          broadcastFleetEvent('mac_action', safeQueued);
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(safeQueued));
        } catch (err) {
          log(`Fleet action queue persistence failed: ${err.message}`);
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Fleet action could not be persisted' }));
        }
      });
      return;
    }

    // M7 (#1555): settings mutations. Same auth door as /fleet/api/mac-action
    // (a valid signed token or Telegram initData) — deliberately NOT the
    // unauthenticated /refresh-policy pattern from #1622. The route validates
    // the payload and queues one action on the Mac action queue; the Mac drain
    // executes it against the canonical writer (gh-mirror, gh, launchd).
    if (url.pathname === '/fleet/api/settings' && req.method === 'POST') {
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const authHeader = req.headers['x-telegram-init-data'] || '';
      let verdict = isTestAuth ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok && authHeader) {
        const authVer = authorizeForgeAtGateway({ initData: String(authHeader), env });
        if (authVer.ok) verdict = { ok: true };
      }
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      let body = '';
      let bodyBytes = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        bodyBytes += chunk.length;
        if (bodyBytes > MAX_MAC_ACTION_BYTES) { tooLarge = true; return; }
        body += chunk;
      });
      req.on('end', () => {
        if (tooLarge) {
          res.writeHead(413, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'settings payload is too large' }));
        }
        let parsed;
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
        }
        const kind = String(parsed?.kind || '').trim();
        let action = null;
        if (kind === 'refresh') {
          action = { type: 'set_refresh', interval_s: parsed.interval_s };
        } else if (kind === 'project_policy') {
          action = { type: 'set_project_policy', slug: parsed.slug, tier: parsed.tier };
        } else if (kind === 'dispatch') {
          action = { type: 'set_dispatch', paused: parsed.paused };
        } else if (kind === 'watch') {
          action = { type: 'set_watch', on: parsed.on };
        } else if (kind === 'owner_marker') {
          action = { type: 'owner_marker', number: parsed.number, marker: parsed.marker };
        } else if (kind === 'cron_change') {
          action = {
            type: 'cron_change',
            machine: parsed.machine,
            job: parsed.job,
            scope: parsed.scope,
            interval_s: parsed.interval_s,
            actor: parsed.actor || 'fleet-v14',
          };
        } else if (kind === 'cron_check') {
          action = {
            type: 'cron_check',
            machine: parsed.machine,
            job: parsed.job,
            scope: parsed.scope,
            actor: parsed.actor || 'fleet-v14',
          };
        } else if (kind === 'cron_pause') {
          action = {
            type: 'cron_pause',
            machine: parsed.machine,
            job: parsed.job,
            scope: parsed.scope,
            paused: parsed.paused,
            actor: parsed.actor || 'fleet-v14',
          };
        } else if (kind === 'cron_delete') {
          action = {
            type: 'cron_delete',
            machine: parsed.machine,
            job: parsed.job,
            scope: parsed.scope,
            actor: parsed.actor || 'fleet-v14',
          };
        } else if (kind === 'cron_refresh') {
          action = {
            type: 'cron_refresh',
            machine: parsed.machine || '',
            actor: parsed.actor || 'fleet-v14',
          };
        } else if (kind === 'allowance_refresh') {
          action = {
            type: 'allowance_refresh',
            force: parsed.force === true,
            ...(typeof parsed.pool === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(parsed.pool)
              ? { pool: parsed.pool } : {}),
            actor: parsed.actor || 'fleet-v14',
          };
        } else if (kind === 'cron_set_agent') {
          action = {
            type: 'cron_set_agent',
            machine: parsed.machine,
            job: parsed.job,
            scope: parsed.scope,
            agent: parsed.agent,
            actor: parsed.actor || 'fleet-v14',
          };
        } else {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'unknown settings kind' }));
        }
        try {
          const queued = queueMacActionStatus(action, { queue: macActionQueue });
          if (!queued.ok) {
            res.writeHead(400, { 'content-type': 'application/json' });
            return res.end(JSON.stringify(queued));
          }
          const safeQueued = { ...queued, action: publicMacAction(queued.action) };
          broadcastFleetEvent('mac_action', safeQueued);
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(safeQueued));
        } catch (err) {
          log(`Fleet settings queue persistence failed: ${err.message}`);
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Fleet setting could not be queued' }));
        }
      });
      return;
    }

    // Full fleet snapshot (the dashboard that owns the rows pushes them here).
    // The local fleet-status loopback is unreachable from this host, so the
    // reporter sends the same status.json its own page renders. Auth uses the
    // telemetry secret (a snapshot spans every channel, so no host-scope check).
    if (url.pathname === '/fleet/api/snapshot' && req.method === 'POST') {
      const isTestAuth = String(env.FLEET_TEST_AUTH || '').trim() === '1';
      const auth = authenticateFleetTelemetry({ req, url, env, secret });
      if (!auth.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: auth.reason }));
      }
      const persistPath = env.FLEET_SNAPSHOT_CACHE_PATH || (isTestAuth ? '' : path.join(REPO_ROOT, '.cache', 'fleet-snapshot.json'));
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
        }
        try {
          // #1555: a unified-only push (the VPS2 producer) carries no legacy
          // rows. It must NOT blank the rows cache the 7-tab view reads: when
          // there is no `status.channels[]`, record the unified document only
          // and leave the rows untouched.
          const hasStatus = parsed && parsed.status && typeof parsed.status === 'object'
            && Array.isArray(parsed.status.channels);
          const unifiedOnly = !hasStatus && parsed && parsed.unified;
          let saved = { ok: true, snapshot: null };
          if (!unifiedOnly) {
            const rawStatus = parsed && parsed.status && typeof parsed.status === 'object' ? parsed.status : parsed;
            let status = rawStatus;
            if (status && typeof status === 'object' && parsed.mac && !status.mac) {
              status = { ...status, mac: parsed.mac };
            }
            if (status && typeof status === 'object' && parsed.agentwatch && typeof parsed.agentwatch === 'object' && !status.agentwatch) {
              status = { ...status, agentwatch: parsed.agentwatch };
            }
            saved = recordFleetSnapshotStatus(status, { persistPath });
            if (!saved.ok) {
              res.writeHead(400, { 'content-type': 'application/json' });
              return res.end(JSON.stringify(saved));
            }
          }
          // M3 (#1555): the full unified fleet-snapshot/v1 document rides
          // alongside the legacy rows. Optional and evidence-only: a push
          // without it (or with a non-v1 payload) leaves the unified cache
          // untouched rather than recording a fake.
          // #1005: a Mac-only partial snapshot must never clobber VPS2's
          // authoritative machines/agent_pool/pipeline/cron/watches/needs_you.
          let unifiedOk = false;
          let standDown = false;
          let macMerged = false;
          if (parsed && parsed.unified) {
            const unifiedPersist = env.FLEET_UNIFIED_CACHE_PATH
              || (isTestAuth ? '' : path.join(REPO_ROOT, '.cache', 'fleet-unified.json'));
            const existing = getFleetUnifiedStatus({ persistPath: unifiedPersist });
            const incoming = parsed.unified && typeof parsed.unified === 'object'
              ? { ...parsed.unified }
              : parsed.unified;
            const macPartial = auth.host === 'mac' || isMacOnlyUnified(incoming);
            let next = incoming;
            if (macPartial) {
              const merged = mergeMacPartialUnified(existing, incoming, { now: Date.now() });
              standDown = merged.standDown;
              macMerged = merged.merged;
              if (standDown) {
                next = null;
              } else {
                next = merged.unified;
                if (next && typeof next === 'object' && next.cron && incoming && incoming.cron) {
                  next.cron = mergeCronDocs(existing?.cron, incoming.cron);
                }
              }
            } else if (incoming && typeof incoming === 'object' && incoming.cron) {
              incoming.cron = mergeCronDocs(existing?.cron, incoming.cron);
            }
            if (next) {
              const recorded = recordFleetUnifiedStatus(next, { persistPath: unifiedPersist });
              unifiedOk = recorded.ok;
              if (recorded.ok) {
                broadcastFleetEvent('unified', {
                  ...recorded.unified,
                  agentPriority: resolveAgentPriorityStatus(recorded.unified, { env }),
                });
              }
            }
          }
          const actionResult = saved.snapshot?.mac?.lastActionResult;
          if (actionResult?.id) {
            const acknowledged = acknowledgeMacActionStatus(actionResult.id, { queue: macActionQueue });
            if (actionResult.ok === false) {
              broadcastFleetEvent('mac_actions_failed', [{
                id: actionResult.id,
                type: actionResult.type || (acknowledged && acknowledged.type) || '',
                ok: false,
                message: actionResult.message || 'Action failed',
                at: actionResult.at || new Date().toISOString(),
              }]);
            } else if (acknowledged) {
              broadcastFleetEvent('mac_actions_acknowledged', [publicMacAction(acknowledged)]);
            }
          }
          if (saved.snapshot) broadcastFleetEvent('snapshot', saved.snapshot);
          const pendingActions = getDispatchableMacActionsStatus({ queue: macActionQueue }).map(publicMacAction);
          const pendingActionIds = getPendingMacActionsStatus({ queue: macActionQueue }).map((action) => action.id);
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({
            ok: true,
            rows: saved.snapshot ? saved.snapshot.rows.length : null,
            receivedAt: saved.snapshot ? saved.snapshot.receivedAt : null,
            stale: saved.snapshot ? saved.snapshot.stale : null,
            unifiedOnly: Boolean(unifiedOnly),
            standDown,
            macMerged,
            pendingActions,
            pendingActionIds,
          }));
        } catch (err) {
          log(`Fleet action queue persistence failed: ${err.message}`);
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Fleet action queue could not be persisted' }));
        }
      });
      return;
    }

    // Human review queue (Mini App). Same web_app button + initData door as
    // /fleet, but served to every bot: any chat's /review button lands here.
    // The landing validates initData against the requesting bot's token first,
    // then auto-matches any other configured bot token (a human may hold the
    // button from any bot). Writes (approve/comment) edit the PM sheet through
    // review-status.mjs, the queue's governed writer.
    if (url.pathname === '/review/' || url.pathname === '/review' || url.pathname === '/review/index.html') {
      const initData = url.searchParams.get('initData') || '';
      if (!initData) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(BOOTSTRAP_REVIEW);
      }
      let botId = url.searchParams.get('bot') || env.TUI_BOT_ID || 'vm';
      let verdict = validateInitData(initData, tokenFor(botId, env));
      if (!verdict.ok && (verdict.reason === 'hash mismatch' || verdict.reason === 'missing initData or bot token')) {
        for (const [k, raw] of Object.entries(env)) {
          if (!k.startsWith('TUI_BOT_TOKEN_')) continue;
          const val = String(raw || '').trim();
          if (!val) continue;
          const candidateBot = k.slice('TUI_BOT_TOKEN_'.length).toLowerCase();
          if (candidateBot === botId) continue;
          const v = validateInitData(initData, val);
          if (v.ok) {
            log(`review landing bot=${botId} auto-matched bot=${candidateBot}`);
            botId = candidateBot;
            verdict = v;
            break;
          }
        }
      }
      if (!verdict.ok) {
        log(`review landing refused (${verdict.reason}) for bot=${botId}`);
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset=utf-8><body style="font:14px system-ui;background:#0b1220;color:#f8fafc;padding:24px">
          <h1>refused</h1><p>${escapeHtml(verdict.reason)}</p></body>`);
      }
      const token = issueToken({ botId, chatId: verdict.chatId, secret, ttlSec: ttl });
      log(`review admitted bot=${botId} ${verdict.boundBy || 'chat'}=${verdict.chatId}`);
      res.writeHead(302, {
        location: `/review/app?token=${encodeURIComponent(token)}`,
        'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ttl}`,
        'cache-control': 'no-store',
      });
      return res.end();
    }

    if (url.pathname === '/review/app') {
      const verdict = isReviewTestAuth(env) ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        log(`review app refused (${verdict.reason})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const reviewHtmlPath = path.join(REPO_ROOT, 'src', 'miniapp', 'review.html');
      try {
        const body = fs.readFileSync(reviewHtmlPath, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      } catch (err) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'review.html not found' }));
      }
    }

    if (url.pathname === '/review/api/state') {
      const authHeader = req.headers['x-telegram-init-data'] || '';
      let verdict = isReviewTestAuth(env) ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok && authHeader) {
        const authVer = authorizeForgeAtGateway({ initData: String(authHeader), env });
        if (authVer.ok) verdict = { ok: true };
      }
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const forceRefresh = url.searchParams.get('refresh') === '1' || req.headers['x-refresh'] === '1';
      const state = await getReviewItems({ env, root: REPO_ROOT, refresh: forceRefresh });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ...state, generatedAt: new Date().toISOString() }));
    }

    if (url.pathname === '/review/api/events') {
      const authHeader = req.headers['x-telegram-init-data'] || '';
      let verdict = isReviewTestAuth(env) ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok && authHeader) {
        const authVer = authorizeForgeAtGateway({ initData: String(authHeader), env });
        if (authVer.ok) verdict = { ok: true };
      }
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders?.();
      reviewSseClients.add(res);
      req.on('close', () => { reviewSseClients.delete(res); });
      getReviewItems({ env, root: REPO_ROOT }).then((state) => {
        res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      }).catch(() => {});
      return;
    }

    if (url.pathname === '/review/api/proof') {
      const verdict = isReviewTestAuth(env) ? { ok: true } : verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const key = String(url.searchParams.get('key') || '').trim();
      const fileId = String(url.searchParams.get('file') || '').trim();
      if (!key || !fileId) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'key and file required' }));
      }
      try {
        const { downloadFile } = await import('./lib/google-store.mjs');
        const ctx = await getReviewContextStatus({ env });
        if (!ctx.ok) {
          res.writeHead(502, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: ctx.reason }));
        }
        const checked = await verifyProofFileStatus(ctx, key, fileId);
        if (!checked.ok) {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: checked.error || 'proof not found' }));
        }
        const dl = await downloadFile(fileId, ctx.token);
        if (!dl.ok || !dl.bytes) {
          res.writeHead(502, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: dl.error || 'proof download failed' }));
        }
        const mime = /^image\/[a-z0-9.+-]+$/i.test(String(checked.file?.mimeType || '')) ? checked.file.mimeType : 'image/png';
        res.writeHead(200, {
          'content-type': mime,
          'content-length': dl.bytes.length,
          'cache-control': 'private, max-age=300',
          'content-disposition': `inline; filename="${String(checked.file?.name || 'proof.png').replace(/["\r\n]/g, '')}"`,
        });
        return res.end(dl.bytes);
      } catch (err) {
        logGatewayError(err);
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'proof upstream unreachable' }));
      }
    }

    if (url.pathname === '/review/api/answer' && req.method === 'POST') {
      // Same renewal grace as every other authed path: the review page
      // stays open longer than one token TTL (live 2026-10-11: heart tap
      // 401'd `bad token` on a page open >15min), and a correctly-signed
      // token inside grace is still the chat-bound bearer, not a new door.
      const verdict = isReviewTestAuth(env) ? { ok: true } : verifyAnyToken(req, url, secret, { renewGraceSec: renewGrace });
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      // A picture rides as base64 in the JSON body, so this route's cap is the
      // picture cap plus slack; review-status enforces the real limit per field.
      const parsed = await readJsonBody(req, { maxBytes: REVIEW_IMAGE_MAX + 65536 });
      if (!parsed.ok) {
        res.writeHead(413, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: parsed.error }));
      }
      const out = await answerReviewItemStatus(parsed.json?.key, parsed.json || {}, { env });
      if (out.ok) {
        // Review screens stay live without polling: push the fresh queue to
        // every open SSE client. Fire-and-forget — never delays the answer.
        getReviewItems({ env, root: REPO_ROOT }).then(
          (state) => broadcastReviewEvent('state', state),
          () => {},
        );
        // Event-driven todo wake-up: the human's tap triages read-only.
        // No-op unless TODO_AGENT_NOTIFY=1 (never in tests).
        try { notifyTodoEvent('answer', parsed.json?.key, env); } catch { /* notify must never fail the answer */ }
      }
      res.writeHead(out.ok ? 200 : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(out));
    }

    if ((url.pathname === '/review/api/approve' || url.pathname === '/review/api/comment') && req.method === 'POST') {
      // Renewal grace, same reason as /review/api/answer above.
      const verdict = isReviewTestAuth(env) ? { ok: true } : verifyAnyToken(req, url, secret, { renewGraceSec: renewGrace });
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: parsed.error }));
      }
      const data = parsed.json || {};
      const out = url.pathname === '/review/api/approve'
        ? await approveReviewItemStatus(data.key, { env })
        : await commentReviewItemStatus(data.key, data.text, data.target, { env });
      if (out.ok) {
        // Same live push as /answer above: the queue changed, tell the screens.
        getReviewItems({ env, root: REPO_ROOT }).then(
          (state) => broadcastReviewEvent('state', state),
          () => {},
        );
        // Event-driven todo wake-up (see /answer above).
        try { notifyTodoEvent(url.pathname === '/review/api/approve' ? 'approve' : 'comment', data.key, env); } catch { /* notify must never fail the verdict */ }
      }
      res.writeHead(out.ok ? 200 : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(out));
    }

    if (url.pathname === '/review/api/question' && req.method === 'POST') {
      // ❓ The owner answers the agent's Additional question. Same renewal
      // grace as the other verdict endpoints; the answer lands in the
      // question cell and the answer wake-up re-runs triage on the row.
      const verdict = isReviewTestAuth(env) ? { ok: true } : verifyAnyToken(req, url, secret, { renewGraceSec: renewGrace });
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: parsed.error }));
      }
      const data = parsed.json || {};
      const out = await answerQuestionStatus(data.key, data.text, { env });
      if (out.ok) {
        getReviewItemsStatus({ env, root: REPO_ROOT }).then(
          (state) => broadcastReviewEvent('state', state),
          () => {},
        );
        try { notifyTodoEvent('answer', data.key, env); } catch { /* notify must never fail the verdict */ }
      }
      res.writeHead(out.ok ? 200 : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(out));
    }

    // TUI session browser (META-1 P3.6). Read-only list plus the one
    // snapshot write bot-host's /tui already performs — tui-attach.sh
    // cannot tell who recorded the row. The token must be bound to the
    // same bot it reads/writes (cross-bot map access refused: same class
    // as the token/path isolation on the terminal routes).
    if (url.pathname === '/tui/api/sessions') {
      const bot = String(url.searchParams.get('bot') || '').trim();
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok || !bot) {
        res.writeHead(!bot ? 400 : 401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: !bot ? 'bot required' : verdict.reason }));
      }
      if (verdict.botId !== bot) {
        log(`tui sessions refused (token is for bot=${verdict.botId}, asked bot=${bot})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'token is for another bot' }));
      }
      const list = listTuiSessions({ env, bot });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, bot, ...list }));
    }

    if (url.pathname === '/tui/api/open' && req.method === 'POST') {
      const bot = String(url.searchParams.get('bot') || '').trim();
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok || !bot) {
        res.writeHead(!bot ? 400 : 401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: !bot ? 'bot required' : verdict.reason }));
      }
      if (verdict.botId !== bot) {
        log(`tui open refused (token is for bot=${verdict.botId}, asked bot=${bot})`);
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'token is for another bot' }));
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: parsed.error }));
      }
      const row = snapshotTuiOpen({ env, bot, chatId: parsed.json?.chat });
      if (!row) {
        res.writeHead(409, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'nothing shared to attach to — send the bot a message first' }));
      }
      log(`tui browser open bot=${bot} chat=${row.chatId} surface=${row.surface}`);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, ...row }));
    }

    // TUI session browser page (META-1 P3.6): the list + open buttons.
    if (url.pathname === '/tui/sessions') {
      const verdict = verifyAnyToken(req, url, secret);
      if (!verdict.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(TUI_BROWSER_HTML);
    }

    // One-click bot forge. The gateway owns the hostname and the initData
    // door, so the forge is mounted here under /forge rather than published on
    // its own port; the page and the create API are the same handler the CLI's
    // `--serve` runs, prefixed. `createForgeHandler` decides the paths and
    // returns false for anything that is not its own.
    if (forge && (url.pathname === '/forge' || url.pathname.startsWith('/forge/'))) {
      const handled = await forge(req, res);
      if (handled) return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'not found' }));
  };
}

/**
 * TUI session browser page (META-1 P3.6). Served bytes, same pattern as the
 * BOOTSTRAP pages above: inline so the page needs no build step and no new
 * route file. Vanilla JS, query passthrough, no server-only imports.
 */
const TUI_BROWSER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>TUI sessions</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 0 0 24px 0; background: #0f172a; color: #e2e8f0;
    font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    -webkit-text-size-adjust: 100%; line-height: 1.5; }
  .masthead { position: sticky; top: 0; z-index: 30; display: flex; align-items: center;
    justify-content: space-between; gap: 10px; background: #0f172a;
    padding: 8px 14px; border-bottom: 1px solid #334155; }
  h1 { color: #f8fafc; font-size: 17px; margin: 0; }
  .btn { background: #1e293b; border: 1px solid #334155; color: #93c5fd;
    border-radius: 6px; padding: 4px 10px; font-size: 13px; cursor: pointer; }
  .row { border: 1px solid #334155; border-radius: 8px; background: #1e293b;
    margin: 10px 14px; padding: 10px 12px; }
  .row .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .chat { font-family: "SF Mono", Consolas, monospace; color: #7dd3fc; font-size: 13px; }
  .meta { font-size: 12px; color: #94a3b8; margin-top: 4px; overflow-wrap: anywhere; }
  .badge { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 9999px;
    font-size: 11px; font-weight: 600; }
  .b-open { background: #065f46; color: #a7f3d0; border: 1px solid #059669; }
  .b-busy { background: #854d0e; color: #fef08a; border: 1px solid #ca8a04; }
  .b-idle { background: #334155; color: #cbd5e1; border: 1px solid #475569; }
  .empty { text-align: center; color: #94a3b8; padding: 32px 14px; }
</style>
</head>
<body>
<div class="masthead">
  <h1>Terminal sessions</h1>
  <button class="btn" id="btn-refresh" type="button">Refresh</button>
</div>
<div id="list"><div class="empty">Loading…</div></div>
<script>
(function () {
  try {
    var tg = window.Telegram && window.Telegram.WebApp;
    if (tg) {
      if (tg.ready) tg.ready();
      if (tg.expand) tg.expand();
      if (tg.disableVerticalSwipes) tg.disableVerticalSwipes();
    }
  } catch (e) {}
  var query = location.search || '';
  var bot = '';
  try { bot = new URLSearchParams(query).get('bot') || ''; } catch (e) {}

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function render(data) {
    var box = document.getElementById('list');
    if (!data || !data.ok || !data.chats || !data.chats.length) {
      box.innerHTML = '<div class="empty">No chat sessions recorded yet.<br>Send the bot a message first, then reopen this.</div>';
      return;
    }
    box.innerHTML = data.chats.map(function (c, i) {
      var badge = c.leaseHeld
        ? '<span class="badge b-busy">turn running</span>'
        : (data.openNow ? '<span class="badge b-open">open now</span>' : '<span class="badge b-idle">idle</span>');
      return '<div class="row"><div class="top"><span class="chat">' + esc(c.chatId) + '</span>' + badge + '</div>' +
        '<div class="meta">' + esc(c.surface) + ' · ' + esc(c.model || '—') + '</div>' +
        (c.workspace ? '<div class="meta">' + esc(c.workspace) + '</div>' : '') +
        '<div style="margin-top:8px"><button class="btn" type="button" data-i="' + i + '">Open terminal</button></div></div>';
    }).join('');
    box.querySelectorAll('button[data-i]').forEach(function (b) {
      b.addEventListener('click', function () { openChat(data.chats[Number(b.getAttribute('data-i'))]); });
    });
  }

  function openChat(c) {
    if (!c) return;
    fetch('/tui/api/open' + query, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat: c.chatId }),
    }).then(function (res) { return res.json().then(function (j) { return { status: res.status, body: j }; }); })
      .then(function (r) {
        if (r.status === 200 && r.body && r.body.ok) {
          // Back to the terminal landing with the same query (bot + token):
          // the cookie or ?token= admits, and the attach resolves the chat
          // this snapshot just recorded.
          location.href = '/' + query;
        } else {
          alert((r.body && r.body.error) || ('open failed (' + r.status + ')'));
        }
      })
      .catch(function () { alert('open failed: network'); });
  }

  function fetchState() {
    fetch('/tui/api/sessions' + query, { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.json(); })
      .then(render)
      .catch(function () {
        document.getElementById('list').innerHTML = '<div class="empty">Could not load sessions.</div>';
      });
  }

  document.getElementById('btn-refresh').addEventListener('click', function () { fetchState(); });
  if (!bot) {
    document.getElementById('list').innerHTML = '<div class="empty">No bot — open this from a bot button in Telegram.</div>';
    return;
  }
  fetchState();
  setInterval(function () {
    if (document.visibilityState === 'visible') fetchState();
  }, 30000);
})();
</script>
</body>
</html>
`;

/**
 * Build the forge route the gateway mounts, or null when this host cannot forge
 * (no repo, unreadable registry). Imported dynamically on purpose: `bot-forge.mjs`
 * imports this module for `validateInitData`, so a static import here would
 * close a load-time cycle.
 */
async function loadForgeRoute({ env, log }) {
  try {
    const [forgeMod, serverMod, userbotMod] = await Promise.all([
      import('./bot-forge.mjs'),
      import('./lib/bot-forge-server.mjs'),
      import('./lib/tg-userbot.mjs'),
    ]);
    const paths = forgeMod.resolvePaths({ env });
    const registry = JSON.parse(fs.readFileSync(paths.registryPath, 'utf8'));
    return serverMod.createForgeHandler({
      env,
      registry,
      // The registry file is written by the create pipeline; the handler
      // re-reads it per state request so a bot created after gateway start
      // appears without a restart. `registry` above is only the fallback.
      registryPath: paths.registryPath,
      basePath: '/forge',
      // The gateway is public and this writes credentials: no loopback
      // admission (behind Caddy every request is loopback), initData only.
      allowLocal: false,
      requireStateAuth: true,
      authorize: (input) => authorizeForgeAtGateway({ initData: input.initData, env }),
      log,
      runCreate: (input) => forgeMod.runForge(
        { ...input, paths, apiBase: forgeMod.DEFAULT_API_BASE },
        { env, createBot: userbotMod.createBot },
      ),
    });
  } catch (err) {
    log(`forge route unavailable: ${err.message}`);
    return null;
  }
}

/**
 * Fetch ttyd's page and serve it with a phone-sized viewport.
 *
 * Two additions, CSS + meta only, no JavaScript (an earlier JS shim threw a
 * SyntaxError on every page load, so page surgery stays declarative):
 * - viewport meta: without it a phone WebView lays the page out at ~980px
 *   and shrinks it into a framed box instead of filling the screen.
 * - margin:0 + full-size html/body: ttyd's bundle sets no body margin, so the
 *   browser default 8px shows as a frame around the terminal.
 * - touch-action on the xterm viewport: lets one-finger vertical pans scroll
 *   the scrollback instead of fighting the canvas.
 * - overscroll-behavior:none on the document AND the viewport: a drag that
 *   scrolls a transcript is the same direction as pull-to-refresh, and
 *   `contain` does not disable the refresh — `none` does, while still
 *   allowing the inner scroll itself.
 */
export const VIEWPORT_HEAD_TAGS = [
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<style>html,body{margin:0!important;padding:0!important;height:100%!important;'
    + 'width:100%!important;overflow:hidden!important;overscroll-behavior:none!important;background:#000!important}'
    + '#terminal-container{width:100%!important;max-width:100%!important;margin:0!important;'
    + 'padding:0!important;height:100%!important}'
    + '#terminal-container .terminal,.terminal{padding:0!important;height:100%!important;'
    + 'width:100%!important;box-sizing:border-box!important}'
    + '.xterm{height:100%!important;width:100%!important}'
    + '.xterm .xterm-viewport{touch-action:pan-y!important;overscroll-behavior:none!important}</style>',
].join('');

export function withPhoneViewport(html) {
  const body = String(html || '');
  if (/<meta[^>]*viewport/i.test(body)) return body;
  if (/<head[^>]*>/i.test(body)) return body.replace(/<head[^>]*>/i, (m) => `${m}${VIEWPORT_HEAD_TAGS}`);
  return `${VIEWPORT_HEAD_TAGS}${body}`;
}

/**
 * Fullscreen button + Mini App viewport lock for the terminal page. Two
 * separate phone complaints, one snippet:
 * - Telegram keeps its own header ("VM2 bot" bar) unless the app requests
 *   fullscreen; the button toggles it (expand fallback).
 * - A vertical drag inside the terminal collapsed the Mini App instead of
 *   scrolling: Telegram claims vertical swipes for its own sheet gestures
 *   unless the app calls disableVerticalSwipes(). That call — on load, not
 *   on tap — is what keeps a scroll gesture inside the terminal.
 * The snippet is tiny and dependency-free apart from Telegram's own loader.
 * Everything is guarded: outside Telegram the button hides itself; unknown
 * API methods are feature-checked (older clients lack both calls).
 */

/**
 * Layout work that must run EVERYWHERE (headless included, so it is
 * verifiable), split from the Telegram-only chrome. Loading the page without
 * Telegram used to be a total no-op, which meant the phone fixes could not be
 * checked here at all.
 */
export const LAYOUT_JS = [
  '(function(){',
  'try{',
  // The rule: the terminal fills the phone's real max width, whatever that is.
  // No device is special-cased, and nothing is measured off a screen size.
  'function avail(){',
  'try{',
  'var vv=window.visualViewport;',
  'var w=(vv&&vv.width)||document.documentElement.clientWidth||window.innerWidth;',
  'return Math.max(1,Math.floor(w));',
  '}catch(e){return Math.max(1,window.innerWidth||1);}',
  '}',
  'function fit(){',
  'try{',
  'var c=document.getElementById("terminal-container");',
  'if(c){',
  // The container does not exist at load either; arm the observer the first
  // time it shows up, not only on the first pass.
  'try{',
  'if(window.ResizeObserver&&!c.__tuiObserved){c.__tuiObserved=1;new window.ResizeObserver(fit).observe(c);}',
  '}catch(e2){}',
  // Widen the container to the viewport itself. Telegram insets the sheet, so
  // the container is narrower than the screen and xterm fits to the inset —
  // that inset was the "gap on the side", and it is native, so the page
  // overreaches the viewport width instead of living inside the inset.
  'c.style.setProperty("width",avail()+"px");',
  'c.style.setProperty("max-width","none");',
  '}',
  'window.dispatchEvent(new Event("resize"));',
  '}catch(e){}',
  // xterm floors columns, so up to one whole cell of background is left over.
  // Absorb it by stretching the grid over the full width — automatic for any
  // width, no size list, no font tuning. Below ~1% the stretch is invisible and
  // it is left off so text stays crisp.
  'setTimeout(function(){',
  'try{',
  'var c=document.getElementById("terminal-container");',
  'var s=document.querySelector(".xterm-screen");',
  'if(!c||!s)return;',
  'var g=s.clientWidth,t=c.clientWidth;',
  'if(g>8&&t>g&&(t-g)/t>0.01){',
  's.style.transform="scaleX("+(t/g)+")";',
  's.style.transformOrigin="left top";',
  '}else if(s.style.transform){s.style.transform="";s.style.transformOrigin="";}',
  '}catch(e){}',
  '},60);',
  '}',
  'try{',
  'var c=document.getElementById("terminal-container");',
  'if(c&&window.ResizeObserver&&!c.__tuiObserved){',
  'c.__tuiObserved=1;new window.ResizeObserver(fit).observe(c);',
  '}',
  '}catch(e){}',
  'try{if(window.visualViewport&&window.visualViewport.addEventListener)',
  'window.visualViewport.addEventListener("resize",fit);}catch(e){}',
  'window.addEventListener("resize",fit);',
  'try{if(window.visualViewport&&window.visualViewport.addEventListener)',
  'window.visualViewport.addEventListener("scroll",fit);}catch(e){}',
  // The Mini App's own chrome settles after load, so fit again as it does.
  '[0,150,600,1500,3000,6000].forEach(function(t){setTimeout(fit,t);});',
  '}catch(e){}',
  '})();',
].join('\n');

/**
 * Touch drag -> transcript scroll keys, so a finger can scroll a fullscreen
 * TUI on a phone.
 *
 * The terminal is per-lane (opencode OR cline, chosen at attach time in
 * scripts/lib/tui-surface.mjs), and the two lanes scroll on DIFFERENT keys:
 *
 *   opencode lane: messages_page_up = PageUp / ctrl+alt+b,
 *                  messages_page_down = PageDown / ctrl+alt+f,
 *                  half page = ctrl+alt+u / ctrl+alt+d,
 *                  line = ctrl+alt+y / ctrl+alt+e
 *                  (docs: https://opencode.ai/docs/nb/keybinds/)
 *   cline lane:    messages_page_up = PageUp / ctrl+meta+b,
 *                  messages_page_down = PageDown / ctrl+meta+f,
 *                  half page = ctrl+meta+u / ctrl+meta+d,
 *                  first/last = ctrl+g / ctrl+meta+g
 *                  (sdk/apps/cli/src/tui/hooks/transcript-keybinds.ts:
 *                  TRANSCRIPT_KEYBINDS)
 *
 * The bridge therefore sends the keys BOTH lanes honour: bare PageUp /
 * PageDown. The ctrl+alt / ctrl+meta variants differ per lane (opencode wants
 * alt, cline wants meta), and the line keys differ too (ctrl+alt+e vs
 * nothing comparable on cline) — so the old ctrl+alt+e / ctrl+alt+u bridge
 * scrolled the opencode lane and did nothing on a cline lane. That is the
 * "scrolls on VM2, dead on VM" shape: the lane in front differs, not the
 * gateway or the phone. xterm passes bare PageUp/PageDown through to the PTY
 * (no modifiers for it to swallow), and both lanes bind them to page scroll.
 *
 * Feel, and why it is still coarse. opencode runs in ALT-SCREEN mode (the TUI
 * owns the whole screen and repaints in place), so there is no document flow
 * and no scrollback for a browser to scroll — measured live: viewport
 * scrollHeight == clientHeight, body overflow hidden, wheel and PageUp change
 * nothing. Scrolling an alt-screen TUI has ONLY ever worked by sending keys to
 * the app, which is what this bridge does. No renderer flag changes that; the
 * DOM renderer changes how text is PAINTED, not what is scrollable.
 *
 * So the question is not "how do we get native scroll" (impossible here) but
 * "how finely can we drive the keys". The bridge was sending one page key per
 * ~1/24th of screen of travel: correct, and the reason a drag feels like a
 * slideshow — each key jumps a WHOLE screen, so finger travel maps to a handful
 * of full-screen jumps no matter how far you drag.
 *
 * opencode binds a LINE key (messages_line_up/down = ctrl+alt+y / ctrl+alt+e,
 * confirmed against the keybind table in the binary and measured moving a live
 * pane), so the WHEEL keeps those for 1:1 feel on the opencode lane. Touch
 * does NOT use them: it keys on bare PageUp/PageDown at page granularity.
 *
 * Why the split (VM4, live 2026-10-11). A touch bridge that sent fine keys for
 * both lanes — ctrl+alt for opencode, ctrl+meta half-page for cline (TRANSCRIPT
 * KEYBINDS) — stranded every cline lane: forty dispatched keys, zero movement.
 * Lab byte-clean room verdict: this ttyd/xterm emits ZERO PTY bytes for
 * Ctrl+Meta+letter, trusted or synthetic (C-M-u/d/b/f all silent), while
 * Ctrl+Alt+letter and bare PageUp/PageDown all produce bytes. xterm swallows
 * the meta combo before it ever becomes bytes, so no app can bind it — the
 * failure is at the xterm layer, not the app layer, and no key-counting probe
 * can see it (dispatched keys are counted; produced bytes were not). Touch
 * therefore sends the one binding both lanes honour through this xterm —
 * bare page keys — and the wheel keeps opencode line keys (cline wheels ride
 * app mouse-reporting, which a trusted wheel reaches regardless).
 *
 * Wheel twin (desktop browsers): a wheel over an alt-screen TUI moves nothing
 * natively — same measurement as above, viewport scrollHeight == clientHeight
 * — so wheel deltas become the same fine steps the drag emits. Where xterm
 * HAS scrollback (plain shells) native scrolling wins and the handler stands
 * aside; ctrl/meta+wheel (zoom) is never touched.
 */
export const TOUCH_SCROLL_JS = [
  '(function(){',
  'try{',
  '// PageUp / PageDown: the scroll keys BOTH lanes honour (opencode keybinds +',
  '// cline TRANSCRIPT_KEYBINDS). The old ctrl+alt+e / ctrl+alt+u bridge scrolled',
  '// opencode only — cline wants ctrl+meta, not ctrl+alt — so a cline lane felt',
  '// dead. Bare page keys need no modifiers, so xterm passes them through.',
  '// One page key per PAGE_PX of travel (an eighth of the screen): finer steps',
  '// would jump full pages per line-px of drag.',
  'var PGUP=33,PGDN=34,MAX_KEYS=3,COOLDOWN_MS=300,',
  'FLING_PX_PER_STEP=160,MAX_FLING_STEPS=6;',
  // Line granularity is WHEEL-ONLY, and opencode-only. opencode binds a LINE key',
  '// (messages_line_up/down = ctrl+alt+y / ctrl+alt+e), lab byte-proven through',
  '// this exact ttyd/xterm (C-A-* produce PTY bytes). The cline TRANSCRIPT',
  '// half-page pair (ctrl+meta+u/d) is NOT sent anymore: lab byte-proven DEAD.',
  '// ttyd 1.7.7\u2019s xterm emits ZERO PTY bytes for Ctrl+Meta+letter — trusted',
  '// or synthetic, keyecho-clean (2026-10-11: C-M-u/d/b/f all silent, C-A-y/e/b/f',
  '// and bare PageUp/PageDown all bytes). xterm swallows the combo before it',
  '// ever becomes bytes, so no app behind the terminal can bind it — the old',
  '// "disjoint lane-agnostic" story was wrong at the xterm layer, not the app',
  '// layer, and it stranded every cline lane (VM4, live 2026-10-11: forty',
  '// dispatched keys, zero movement). The cline lane scrolls on the BARE page',
  '// keys both lanes bind, which is why the touch path below keys on pagePx.',
  'var LINE_UP="y",LINE_DOWN="e",',
  'MAX_LINE_KEYS=6;',
  'var t=null,y0=0,x0=0,acc=0,cumY=0,cumX=0,v=0,v0=0,last=0,active=0,lastDir=0,lastKeyAt=0;',
  'function screen(){return document.querySelector(".xterm-screen")||document.querySelector(".xterm");}',
  'function keys(){return document.querySelector(".xterm-helper-textarea")||screen();}',
  'function now(){try{return performance.now();}catch(e){return Date.now();}}',
  'function pagePx(){',
  'try{',
  'var h=(screen()?(screen().clientHeight||0):0);',
  '// one page key per eighth of the screen: a full page per step is the',
  '// coarsest move either lane has, so finer would jump screens per touchmove',
  'return Math.max(48,Math.round(h/8));',
  '}catch(e){return 96;}',
  '}',
  'function press(code){',
  'var el=keys();if(!el)return;',
  'try{',
  '// Bare page keys: no modifiers for xterm to swallow, and both lanes bind',
  '// them (opencode messages_page_up/down, cline TRANSCRIPT_KEYBINDS).',
  'if(typeof el.focus==="function")el.focus();',
  'var isUp=(code===PGUP);',
  'var o={bubbles:true,cancelable:true,keyCode:code,which:code,',
  'key:isUp?"PageUp":"PageDown",code:isUp?"PageUp":"PageDown",',
  'ctrlKey:false,altKey:false,metaKey:false,shiftKey:false};',
  'el.dispatchEvent(new KeyboardEvent("keydown",o));',
  'el.dispatchEvent(new KeyboardEvent("keyup",o));',
  '}catch(e){}',
  '}',
  '// One LINE step for the wheel on opencode (ctrl+alt+y/e). No meta half:',
  '// see the note above — Ctrl+Meta+letter never becomes PTY bytes here, so',
  '// sending it only doubles dispatched events for nothing. Touch never calls',
  '// this; it keys on bare page keys (drain, below). A platform that eats',
  '// ctrl+alt still degrades to the coarse page key below rather than nothing.',
  'function pressFine(dir){',
  'var el=keys();if(!el)return 0;',
  'var sent=0;',
  'try{',
  'if(typeof el.focus==="function")el.focus();',
  'var up=dir<0;',
  'var fire=function(key,mods){',
  'try{',
  'var K=key.toUpperCase();',
  'var o={bubbles:true,cancelable:true,keyCode:K.charCodeAt(0),which:K.charCodeAt(0),',
  'key:key,code:"Key"+K,ctrlKey:!!mods.ctrl,altKey:!!mods.alt,',
  'metaKey:!!mods.meta,shiftKey:false};',
  'el.dispatchEvent(new KeyboardEvent("keydown",o));',
  'el.dispatchEvent(new KeyboardEvent("keyup",o));',
  'sent++;',
  '}catch(e){}',
  '};',
  '// opencode messages_line_up/down -> ctrl+alt+y / ctrl+alt+e  (one line)',
  'fire(up?LINE_UP:LINE_DOWN,{ctrl:true,alt:true});',
  '}catch(e){}',
  'return sent;',
  '}',
  '// Both directions paced: page keys jump a full page, so an unpaced drag',
  '// would skip whole screens per touchmove on either lane.',
  'function emit(dir){',
  'var t=now();',
  'if(t-lastKeyAt<COOLDOWN_MS)return;',
  'press(dir>0?PGDN:PGUP);lastDir=dir>0?1:-1;lastKeyAt=t;',
  '}',
  '// linePx is the touch ACTIVATION threshold only (a tap still types): the',
  '// gesture must be unambiguous before anything scrolls. Keys themselves are',
  '// page-paced (drain, below) — line keys would be 1:1 on opencode but are',
  '// dead silence on a cline lane (see the note above), and a scroll that',
  '// moves on both lanes beats a smooth one that strands one of them.',
  'function linePx(){',
  'try{return 18;}catch(e){return 18;}',
  '}',
  '// emitFine is the WHEEL path: opencode line keys (see pressFine), with NO',
  '// time-based cooldown — the wheel accumulator already admits a bounded run',
  '// per event (MAX_LINE_KEYS), so a key cannot escape without wheel travel.',
  '// Falls back to the coarse page key if the fine dispatch sent nothing, so',
  '// a platform that eats ctrl+alt degrades instead of dying silently.',
  'function emitFine(dir){',
  'if(pressFine(dir)>0){lastDir=dir>0?1:-1;return;}',
  'var t=now();',
  'if(t-lastKeyAt<COOLDOWN_MS)return;',
  'press(dir>0?PGDN:PGUP);lastDir=dir>0?1:-1;lastKeyAt=t;',
  '}',
  '// drain is the TOUCH path: bare page keys at page granularity, paced by the',
  '// 300ms cooldown in emit (a page key is a WHOLE screen — an unpaced burst',
  '// would skip screens per touchmove). Page keys are the one binding BOTH',
  '// lanes honour through this xterm (lab byte-proven), so a drag moves on',
  '// opencode AND cline; the old fine-key drain stranded cline (VM4 live).',
  'function drain(){',
  'var s=pagePx(),n=0;',
  'while(acc>=s&&n<MAX_LINE_KEYS){acc-=s;emit(1);n++;}',
  'while(acc<=-s&&n<MAX_LINE_KEYS){acc+=s;emit(-1);n++;}',
  '}',
  'function down(e){',
  'if(active||!e.touches||e.touches.length!==1)return;',
  't=e.touches[0];y0=t.clientY;x0=(t.clientX||0);v=0;v0=0;acc=0;cumY=0;cumX=0;last=now();',
  '}',
  'function move(e){',
  'if(!t||!e.touches||e.touches.length!==1)return;',
  'var y=e.touches[0].clientY,dy=y0-y,n=now();',
  'y0=y;',
  '// Contain the gesture before the scroll threshold: a vertical-dominant',
  '// drag is ours from 10px, so pull-to-refresh never sees its head. Below',
  '// that a tap still types and a nudge still belongs to the page.',
  'cumY+=dy;cumX+=((e.touches[0].clientX||0)-x0);x0=(e.touches[0].clientX||0);',
  'if(!active&&Math.abs(cumY)>=10&&Math.abs(cumY)>=Math.abs(cumX)){try{e.preventDefault();}catch(err){}}',
  // A drag becomes a scroll at ONE LINE of travel, not one page-key worth: the',
  '// gesture has to be unambiguous (a tap still types) without demanding a',
  '// whole eighth-screen before anything moves.',
  'if(!active&&Math.abs(acc+dy)>=linePx()){active=1;}',
  'acc+=dy;',
  'v=dy/Math.max(1,n-last);last=n;',
  'v0=v;',
  'drain();',
  'if(active){try{e.preventDefault();}catch(err){}}',
  '}',
  'function up(){',
  'if(!t)return;',
  't=null;',
  // Momentum: a flick keeps scrolling for a few steps, one per frame, so it',
  '// glides instead of stopping dead. Steps are page keys (see drain) and run',
  '// through emit\u2019s 300ms cooldown, so a fling adds at most a page or two \u2014',
  '// capped, and it ends on its own.',
  'var steps=0;',
  'try{',
  'steps=Math.min(MAX_FLING_STEPS,Math.round(Math.abs(v)*FLING_PX_PER_STEP/pagePx()));',
  '}catch(e){}',
  'var dir=v>0?1:-1;',
  'acc=0;active=0;v=0;',
  'if(steps>0){',
  'var n=0;',
  'var tick=function(){',
  'if(n++>=steps)return;',
  'emit(dir);',
  'try{requestAnimationFrame(tick);}catch(e){}',
  '};',
  'try{requestAnimationFrame(tick);}catch(e){}',
  '}',
  '}',
  '// Wheel: the desktop-browser twin of the drag above. Alt-screen TUIs have',
  '// no scrollback for the browser to move, so wheel deltas become fine steps;',
  '// plain shells keep their native scroll (stand aside, no preventDefault).',
  'var wacc=0;',
  'function nativeScrollable(){',
  'try{',
  'var vp=document.querySelector(".xterm-viewport");',
  'return !!(vp&&(vp.scrollHeight-vp.clientHeight>4));',
  '}catch(e){return true;}',
  '}',
  'function wheel(e){',
  'try{',
  'if(!e||e.ctrlKey||e.metaKey)return;',
  'var d=typeof e.deltaY==="number"?e.deltaY:0;',
  'if(e.deltaMode===1)d*=16;',
  'if(!d)return;',
  'if(nativeScrollable())return;',
  'wacc+=d;',
  'var s=40,n=0;',
  'while(wacc>=s&&n<MAX_LINE_KEYS){wacc-=s;emitFine(1);n++;}',
  'while(wacc<=-s&&n<MAX_LINE_KEYS){wacc+=s;emitFine(-1);n++;}',
  'try{e.preventDefault();}catch(err){}',
  '}catch(err){}',
  '}',
  'var h={touchstart:down,touchmove:move,touchend:up,touchcancel:up};',
  'var bound=null,tries=0;',
  'function arm(){',
  'try{',
  'var el=document.querySelector(".xterm-screen");',
  'if(!el)return false;',
  'if(el===bound)return true;',
  'if(bound){',
  '["touchstart","touchmove","touchend","touchcancel"].forEach(function(t){',
  'try{bound.removeEventListener(t,h[t]);}catch(e){}});',
  'try{bound.removeEventListener("wheel",wheel);}catch(e){}',
  '}',
  'el.addEventListener("touchstart",h.touchstart,{passive:true});',
  'el.addEventListener("touchmove",h.touchmove,{passive:false});',
  'el.addEventListener("touchend",h.touchend,{passive:true});',
  'el.addEventListener("touchcancel",h.touchcancel,{passive:true});',
  'el.addEventListener("wheel",wheel,{passive:false});',
  'bound=el;',
  'return true;',
  '}catch(e){return false;}',
  '}',
  '// The terminal does not exist when this file runs: ttyd mounts xterm after',
  '// its bundle boots, so attaching once at load attached nothing and a finger',
  '// drag did nothing at all. Poll until it is there, then attach; if xterm is',
  '// ever re-created the element changes and this re-arms.',
  'var iv=setInterval(function(){tries++;if(arm()||tries>240)clearInterval(iv);},150);',
  'try{window.addEventListener("resize",function(){arm();});}catch(e){}',
  '}catch(e){}',
  '})();',
].join('\n');

/** Telegram-only chrome: fullscreen, expand, and the swipe lock. */
export const FULLSCREEN_WIDGET_JS = [
  '(function(){',
  'try{',
  'var tg=(window.Telegram&&window.Telegram.WebApp)?window.Telegram.WebApp:null;',
  "var b=document.getElementById('tui-fsbtn');",
  'if(!b)return;',
  "if(!tg){b.style.display='none';return;}",
  'if(tg.ready)tg.ready();',
  'try{if(tg.expand)tg.expand();}catch(e){}',
  'try{if(tg.disableVerticalSwipes)tg.disableVerticalSwipes();}catch(e){}',
  'function refit(){try{window.dispatchEvent(new Event(\'resize\'));}catch(e){}}',
  'function go(){',
  'try{',
  'if(tg.isFullscreen&&tg.exitFullscreen){tg.exitFullscreen();}',
  'else if(tg.requestFullscreen){tg.requestFullscreen();}',
  'else if(tg.expand){tg.expand();}',
  '}catch(e){}',
  'setTimeout(refit,300);setTimeout(refit,1000);',
  '}',
  // Fullscreen on load, not only on tap: Telegram opens a Mini App with its own
  // header AND horizontal insets, and only real fullscreen removes them — no
  // page CSS can reach a native inset. Guarded on isFullscreen, and retried
  // once because some clients refuse the call during the first tick.
  'setTimeout(function(){try{if(tg.requestFullscreen&&!tg.isFullscreen)tg.requestFullscreen();}catch(e){}refit();},600);',
  'setTimeout(function(){try{if(tg.requestFullscreen&&!tg.isFullscreen)tg.requestFullscreen();}catch(e){}refit();},1800);',
  "b.addEventListener('click',go);",
  "try{tg.onEvent('viewportChanged',refit);}catch(e){}",
  // No floating burger here by design: every terminal surface carries its
  // own left burger in the shell header (browser picker bar and Telegram
  // slim bar alike), which opens the Mini Apps drawer directly. A second
  // floating button meant a different thing per surface — removed 2026-10-11.
  // Fullscreen/expand/swipe handling above is untouched.
  '}catch(e){}',
  '})();',
].join('\n');

/**
 * TEMP-DEBUG 2026-09-28: on-screen geometry readout, switched on only when the
 * gateway appends tui_measure=1 to the landing URL (TUI_PAGE_DEBUG=1). Remove
 * once the phone layout is confirmed.
 */
export const MEASURE_JS = [
  '(function(){',
  'try{',
  'window.__tuiAtLoad=!!document.querySelector(".xterm-screen");',
  "if(!/[?&]tui_measure=1/.test(location.search))return;",
  'setTimeout(function(){',
  'var c=document.getElementById("terminal-container");',
  'var x=document.querySelector(".xterm");',
  'var s=document.querySelector(".xterm-screen");',
  'var vp=window.visualViewport;',
  'var d=document.createElement("pre");',
  'd.id="tui-measure";',
  'd.style.cssText="position:fixed;left:2px;bottom:2px;z-index:99999;margin:0;'
    + 'background:rgba(0,0,0,.85);color:#0f0;font:9px/1.3 monospace;padding:2px 3px;";',
  'd.textContent=JSON.stringify({',
  'iw:window.innerWidth,dpr:window.devicePixelRatio,',
  'vvw:vp?Math.round(vp.width):null,vvs:vp?vp.scale:null,',
  'cw:c?c.clientWidth:null,xw:x?x.clientWidth:null,sw:s?Math.round(s.clientWidth):null,',
  'atLoad:window.__tuiAtLoad,screenNow:!!document.querySelector(".xterm-screen"),',
  'taNow:!!document.querySelector(".xterm-helper-textarea")',
  '});',
  'document.body.appendChild(d);',
  '},8000);',
  '}catch(e){}',
  '})();',
].join('\n');

/**
 * Escape hatch back to the shell for a STANDALONE terminal page (typed
 * domain, bookmark, pasted tty link). The shell's terminal tab owns nav
 * through its own header burger, so when framed this stays hidden — exactly
 * one burger is ever visible per surface. Top-level it shows a ☰ that
 * returns to the shell's terminal tab, forwarding the page's own ?token=
 * (cookie-only sessions fall back to the ungated login entry, which heals
 * through the cookie or shows the sign-in honestly).
 */
export const SHELL_ESCAPE_JS = [
  '(function(){',
  'try{',
  'try{if(window.top!==window.self)return;}catch(e){return;}',
  'var b=document.getElementById("tui-shellbtn");',
  'if(!b)return;',
  'b.style.display="block";',
  'b.addEventListener("click",function(){',
  'try{',
  'var q=new URLSearchParams(location.search||"");',
  'var t=q.get("token")||"";',
  'var bot=(b.getAttribute("data-bot")||"").trim();',
  'if(t){location.href="/app/app?token="+encodeURIComponent(t)',
  '+(bot?"&bot="+encodeURIComponent(bot):"")+"&tab=tui";}',
  'else{location.href="/app/login?tab=tui";}',
  '}catch(e){try{location.href="/app/login?tab=tui";}catch(e2){}}',
  '});',
  '}catch(e){}',
  '})();',
].join('\n');

export const FULLSCREEN_WIDGET = [
  '<script src="https://telegram.org/js/telegram-web-app.js"></script>',
  '<button id="tui-fsbtn" title="fullscreen" style="position:fixed;top:8px;right:8px;'
    + 'z-index:9999;width:40px;height:40px;border-radius:20px;border:1px solid #555;'
    + 'background:rgba(20,20,20,.7);color:#eee;font-size:20px;line-height:1;cursor:pointer;">&#x26F6;</button>',
  '<button id="tui-shellbtn" data-bot="" title="Mini Apps" aria-label="Menu" style="display:none;position:fixed;top:8px;left:8px;'
    + 'z-index:9999;width:40px;height:40px;border-radius:20px;border:1px solid #555;'
    + 'background:rgba(20,20,20,.7);color:#eee;font-size:20px;line-height:1;cursor:pointer;">&#x2630;</button>',
  `<script>${LAYOUT_JS}</script>`,
  `<script>${TOUCH_SCROLL_JS}</script>`,
  `<script>${FULLSCREEN_WIDGET_JS}</script>`,
  `<script>${SHELL_ESCAPE_JS}</script>`,
].join('');

// SHELL_BURGER_BUTTON / withShellBurger retired 2026-10-11: the floating
// in-frame burger duplicated the shell header burger with different meaning
// per surface. Every framed terminal surface (browser picker bar, Telegram
// slim bar) carries the drawer burger in its own header now; the standalone
// page keeps only the top-level escape above (hidden when framed), so a bare
// domain or pasted /tty*/ link is never a dead end without nav.

function escapeAttr(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export function withFullscreenButton(html, shellBot = '') {
  const body = String(html || '');
  if (body.includes('tui-fsbtn')) return body;
  const widget = shellBot
    ? FULLSCREEN_WIDGET.replace('data-bot=""', `data-bot="${escapeAttr(shellBot)}"`)
    : FULLSCREEN_WIDGET;
  if (/<\/body\s*>/i.test(body)) return body.replace(/<\/body\s*>/i, (m) => `${widget}${m}`);
  return `${body}${widget}`;
}

export function withGeometryProbe(html) {
  const body = String(html || '');
  if (body.includes('tui-measure')) return body;
  return body.replace(/<\/body\s*>/i, (m) => `<script>${MEASURE_JS}</script>${m}`);
}
function serveTtydPage(req, res, ttydBase, upstreamPath = '/tty/', ttydCredential = '', shellBot = '') {
  const target = new URL(upstreamPath, ttydBase);
  const upstream = http.request(
    {
      hostname: target.hostname,
      port: target.port || 80,
      path: target.pathname,
      method: 'GET',
      headers: {
        host: new URL(ttydBase).host,
        'accept-encoding': 'identity',
        authorization: `Basic ${ttydCredential}`,
      },
    },
    (up) => {
      const chunks = [];
      up.on('data', (c) => chunks.push(c));
      up.on('end', () => {
        let out = Buffer.concat(chunks);
        // Phone viewport injection is for the terminal page only; error
        // bodies pass through untouched.
        if ((up.statusCode || 200) === 200) {
          let page = withPhoneViewport(out.toString('utf8'));
          page = withFullscreenButton(page, shellBot);
          page = withGeometryProbe(page);
          out = Buffer.from(page, 'utf8');
        }
        res.writeHead(up.statusCode || 200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': String(out.length),
        });
        res.end(out);
      });
    },
  );
  upstream.on('error', (err) => {
    console.error('[tui-gateway] ttyd page error:', err && err.message ? err.message : err);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'ttyd unreachable' }));
  });
  upstream.end();
}

export async function start(env = process.env) {
  const port = Number(env.TUI_GATEWAY_PORT || 8897);
  const bind = env.TUI_GATEWAY_BIND || '127.0.0.1';
  const log = (m) => console.log('[tui-gateway]', m);
  const forge = await loadForgeRoute({ env, log });
  const handle = createGateway({ env, log, forge });
  const server = http.createServer((req, res) => {
    // A 500 with no reason is a dead end for whoever is debugging it at 2am.
    handle(req, res).catch((err) => {
      console.error('[tui-gateway] handler threw:', err && err.stack ? err.stack : err);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'gateway error' }));
    });
  });
  server.listen(port, bind, () => console.log(`[tui-gateway] listening on ${bind}:${port} -> ${env.TUI_TTYD_URL || 'http://127.0.0.1:8896'}`));
  return server;
}

if (process.argv[1] && process.argv[1].endsWith('tui-gateway.mjs')) {
  start().catch((err) => {
    console.error('[tui-gateway] start failed:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}
