/**
 * One list for the eleven Telegram mini-apps (META-1 P1).
 *
 * Nothing imports this yet. A later phase derives the shell, the gateway
 * allowlist, and the help text from it. Add an app by one line. Hide an app
 * with `enabled: false` on that line. This file does not change a live route.
 *
 * The name is `miniapp-registry` so it cannot be confused with
 * `bots/registry.json`.
 */

export const MINI_APPS = [
  { id: 'bugs', title: 'Bugs', icon: 'bug', route: '/bugs', kind: 'native', enabled: true, scopes: ['bugs:read'], health: '/bugs/app' },
  { id: 'fleet', title: 'Fleet', icon: 'radio', route: '/fleet', kind: 'native', enabled: true, scopes: ['fleet:read'], health: '/fleet/api/state' },
  { id: 'review', title: 'Review', icon: 'check', route: '/review', kind: 'native', enabled: true, scopes: ['review:read', 'review:write'], health: '/review/api/state' },
  { id: 'tgtg', title: 'Too Good To Go', icon: 'bag', route: 'https://tgtg.health-tracker.co.uk/tg', kind: 'native', enabled: true, scopes: ['tgtg:read'], health: 'https://tgtg.health-tracker.co.uk/tg' },
  { id: 'tax', title: 'Tax calendar', icon: 'calendar', route: 'https://app.health-tracker.co.uk/agenda/?tab=tax', kind: 'external', enabled: true, scopes: ['agenda:read'], health: 'https://app.health-tracker.co.uk/agenda/?tab=tax' },
  { id: 'agenda', title: 'Agenda', icon: 'list', route: 'https://app.health-tracker.co.uk/agenda/?tab=agenda', kind: 'external', enabled: true, scopes: ['agenda:read'], health: 'https://app.health-tracker.co.uk/agenda/?tab=agenda' },
  { id: 'hotels', title: 'Hotels', icon: 'bed', route: 'https://app.health-tracker.co.uk/agenda/?tab=hostels', kind: 'external', enabled: true, scopes: ['agenda:read'], health: 'https://app.health-tracker.co.uk/agenda/?tab=hostels' },
  { id: 'tui', title: 'Terminal', icon: 'terminal', route: '/tui', kind: 'tty', enabled: true, scopes: ['tui:attach'], health: '/tui' },
  { id: 'forge', title: 'Forge', icon: 'hammer', route: '/forge', kind: 'native', enabled: true, scopes: ['forge:use'], health: '/forge' },
  { id: 'webvps4', title: 'Web VPS4', icon: 'globe', route: 'https://web4.health-tracker.co.uk/', kind: 'external', enabled: true, scopes: ['web:open'], health: 'https://web4.health-tracker.co.uk/' },
  { id: 'webvps2', title: 'Web VPS2', icon: 'globe', route: 'https://web2.health-tracker.co.uk/', kind: 'external', enabled: true, scopes: ['web:open'], health: 'https://web2.health-tracker.co.uk/' },
] as const;

export type MiniAppDef = (typeof MINI_APPS)[number];
export type MiniAppId = MiniAppDef['id'];
export type MiniAppKind = MiniAppDef['kind'];

export const MINI_APP_IDS: readonly MiniAppId[] = MINI_APPS.map((app) => app.id);

export function miniAppById(id: string): MiniAppDef | undefined {
  return MINI_APPS.find((app) => app.id === id);
}

export function enabledMiniApps(): readonly MiniAppDef[] {
  return MINI_APPS.filter((app) => app.enabled);
}
