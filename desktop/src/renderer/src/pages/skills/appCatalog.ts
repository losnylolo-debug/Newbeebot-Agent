import rawCatalog from './appCatalog.json'
import type { McpServerConfig } from '../../types'

/**
 * A curated library of third-party MCP servers that ship with the client, so a
 * user can connect an app (Feishu, Notion, Brave Search …) by signing in with
 * the browser or pasting an API key instead of hand-writing mcp.json.
 *
 * The data is connection facts only: endpoint, transport, auth fields.
 */

/** One credential an API-key app asks for. `e` is an env var (stdio), `hd` a header (http). */
export interface AppAuthField {
  l: string
  h?: string
  e?: string
  hd?: string
  pf?: string
  ph?: string
}

/** One way to connect: browser sign-in (link), API key (key), or a local desktop server. */
export interface AppAuth {
  k: string
  l: string
  du?: string
  f?: AppAuthField[]
  st?: string[]
}

export interface AppEntry {
  id: string
  /** Vendor name. */
  n: string
  /** Chinese display name, when it differs. */
  zn?: string
  /** Chinese one-liner. */
  zd?: string
  /** English one-liner, for apps without a Chinese one. */
  d?: string
  c: string
  /** Primary connection kind: link | key | none | local. */
  k: string
  t: string
  u?: string
  cmd?: string
  args?: string[]
  e?: Record<string, string>
  au?: AppAuth[]
  w?: string
  i?: string
  ft?: number
}

export const APP_CATALOG: AppEntry[] = (rawCatalog as { apps: AppEntry[] }).apps

export const APP_CATEGORY_ORDER = [
  'productivity',
  'coding',
  'data-analytics',
  'research',
  'design',
  'automation',
  'documents',
  'other',
] as const

export const APP_CATEGORY_LABEL: Record<string, string> = {
  productivity: 'apps_cat_productivity',
  coding: 'apps_cat_coding',
  'data-analytics': 'apps_cat_data',
  research: 'apps_cat_research',
  design: 'apps_cat_design',
  automation: 'apps_cat_automation',
  documents: 'apps_cat_documents',
  other: 'apps_cat_other',
}

export function appName(app: AppEntry): string {
  return app.zn || app.n
}

export function appSummary(app: AppEntry): string {
  return app.zd || app.d || ''
}

export function appCategoryLabel(app: AppEntry): string {
  return APP_CATEGORY_LABEL[app.c] || APP_CATEGORY_LABEL.other
}

/** Whether the app has a browser sign-in option. */
export function hasLogin(app: AppEntry): boolean {
  return (app.au || []).some((o) => o.k === 'link')
}

/** The API-key option, when the app accepts one. */
export function keyOption(app: AppEntry): AppAuth | undefined {
  return (app.au || []).find((o) => o.k === 'key')
}

/** The local-server option, when the app needs its desktop build running. */
export function localOption(app: AppEntry): AppAuth | undefined {
  return (app.au || []).find((o) => o.k === 'local')
}

/** Stable key for one credential input, used to hold what the user typed. */
export function fieldKey(field: AppAuthField, index: number): string {
  return field.e || field.hd || field.l || String(index)
}

/**
 * Build the server entry for an app. `key` is only used when the user is
 * connecting through an API key; a browser sign-in needs no credentials here —
 * the server obtains them when it answers 401.
 */
export function buildAppConfig(app: AppEntry, key?: AppAuth, values?: Record<string, string>): McpServerConfig {
  const cfg: McpServerConfig = {
    name: app.id,
    type: app.t === 'stdio' ? 'stdio' : 'streamable-http',
  }
  if (app.t === 'stdio') {
    cfg.command = app.cmd || 'npx'
    if (app.args && app.args.length) cfg.args = [...app.args]
    const env: Record<string, string> = { ...(app.e || {}) }
    if (key) {
      ;(key.f || []).forEach((field, index) => {
        const value = (values?.[fieldKey(field, index)] || '').trim()
        if (field.e && value) env[field.e] = (field.pf || '') + value
      })
    }
    if (Object.keys(env).length) cfg.env = env
  } else {
    cfg.url = app.u || ''
    if (key) {
      const headers: Record<string, string> = {}
      ;(key.f || []).forEach((field, index) => {
        const value = (values?.[fieldKey(field, index)] || '').trim()
        if (field.hd && value) headers[field.hd] = (field.pf || '') + value
      })
      if (Object.keys(headers).length) cfg.headers = headers
    }
  }
  return cfg
}
