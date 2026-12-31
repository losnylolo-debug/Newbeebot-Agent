import React, { useMemo, useState } from 'react'
import { CheckCircle2, ExternalLink, Loader2, Search, XCircle } from 'lucide-react'
import { t } from '../../i18n'
import apiClient from '../../api/client'
import type { McpServerConfig } from '../../types'
import { Modal, TextInput } from '../settings/primitives'
import {
  APP_CATALOG,
  APP_CATEGORY_LABEL,
  APP_CATEGORY_ORDER,
  appName,
  appSummary,
  buildAppConfig,
  fieldKey,
  hasLogin,
  keyOption,
  localOption,
  type AppAuth,
  type AppEntry,
} from './appCatalog'

type Outcome =
  | { kind: 'ok'; tools: number }
  | { kind: 'auth' }
  | { kind: 'error'; msg: string }

interface AppCatalogModalProps {
  open: boolean
  /** Servers already configured; one with the same name is not added twice. */
  existing: McpServerConfig[]
  onClose: () => void
  /** Persist one new server entry. Throws with a readable message on failure. */
  onAdd: (cfg: McpServerConfig) => Promise<void>
}

const valueKey = (appId: string, field: ReturnType<typeof fieldKey>) => `${appId}::${field}`

const AppIcon: React.FC<{ app: AppEntry }> = ({ app }) => {
  const [broken, setBroken] = useState(false)
  if (app.i && !broken) {
    return (
      <img
        src={app.i}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className="w-9 h-9 rounded-lg object-cover flex-shrink-0 bg-inset"
      />
    )
  }
  return (
    <div className="w-9 h-9 rounded-lg bg-accent-soft text-accent flex items-center justify-center flex-shrink-0 text-sm font-semibold">
      {appName(app).slice(0, 1).toUpperCase()}
    </div>
  )
}

const badgeKey = (app: AppEntry): string => {
  if (app.k === 'link') return keyOption(app) ? 'apps_library_badge_both' : 'apps_library_badge_login'
  if (app.k === 'key') return 'apps_library_badge_key'
  if (app.k === 'local') return 'apps_library_badge_local'
  return 'apps_library_badge_none'
}

const AppCatalogModal: React.FC<AppCatalogModalProps> = ({ open, existing, onClose, onAdd }) => {
  const [query, setQuery] = useState('')
  const [cat, setCat] = useState('all')
  const [busy, setBusy] = useState<string | null>(null)
  /** The app whose API-key form is open. */
  const [keyForm, setKeyForm] = useState<string | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [outcome, setOutcome] = useState<Record<string, Outcome>>({})
  const [stepsFor, setStepsFor] = useState<string | null>(null)

  const added = useMemo(() => new Set(existing.map((s) => s.name)), [existing])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return APP_CATALOG.filter((app) => {
      if (cat !== 'all' && app.c !== cat) return false
      if (!q) return true
      return [app.n, app.zn, app.zd, app.d, app.id].some((text) => (text || '').toLowerCase().includes(q))
    })
  }, [query, cat])

  const probe = async (app: AppEntry, cfg: McpServerConfig) => {
    try {
      const res = await apiClient.testMcpServer({ ...cfg, disabled: false })
      if (res.ok) {
        setOutcome((prev) => ({ ...prev, [app.id]: { kind: 'ok', tools: (res.tools || []).length } }))
      } else if (res.needs_auth) {
        setOutcome((prev) => ({ ...prev, [app.id]: { kind: 'auth' } }))
      } else {
        setOutcome((prev) => ({ ...prev, [app.id]: { kind: 'error', msg: res.error || res.message || '' } }))
      }
    } catch (err) {
      setOutcome((prev) => ({ ...prev, [app.id]: { kind: 'error', msg: (err as Error).message } }))
    }
  }

  const connect = async (app: AppEntry, opt?: AppAuth) => {
    if (busy || added.has(app.id)) return
    const key = opt && opt.k === 'key' ? opt : undefined
    if (key) {
      const missing = (key.f || []).find((field, index) => !(values[valueKey(app.id, fieldKey(field, index))] || '').trim())
      if (missing) {
        // Ask for the credential before writing anything to mcp.json.
        setKeyForm(app.id)
        return
      }
    }
    const cfg = buildAppConfig(app, key, values)
    setBusy(app.id)
    setOutcome((prev) => {
      const next = { ...prev }
      delete next[app.id]
      return next
    })
    try {
      await onAdd(cfg)
      setKeyForm(null)
      setStepsFor(null)
      await probe(app, cfg)
    } catch (err) {
      setOutcome((prev) => ({ ...prev, [app.id]: { kind: 'error', msg: (err as Error).message } }))
    } finally {
      setBusy(null)
    }
  }

  const startKeyForm = (app: AppEntry) => {
    setKeyForm(app.id)
    setStepsFor(null)
  }

  return (
    <Modal open={open} size="xl" title={t('apps_library_title')} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-xs text-content-tertiary leading-relaxed">{t('apps_library_desc')}</p>
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-content-tertiary" />
          <TextInput
            value={query}
            autoFocus
            spellCheck={false}
            placeholder={t('apps_library_search')}
            onChange={(e) => setQuery(e.target.value)}
            style={{ paddingLeft: 32 }}
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(['all', ...APP_CATEGORY_ORDER] as string[]).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setCat(key)}
              className={`px-2.5 py-1 rounded-full text-[11px] border transition-colors cursor-pointer ${
                cat === key
                  ? 'border-accent text-accent bg-accent-soft'
                  : 'border-default text-content-tertiary hover:text-content-secondary'
              }`}
            >
              {key === 'all' ? t('apps_library_all') : t(APP_CATEGORY_LABEL[key])}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-content-tertiary">{t('apps_library_note')}</p>

        {filtered.length === 0 ? (
          <div className="py-10 text-center">
            <p className="text-sm text-content-secondary">{t('apps_library_empty')}</p>
            <p className="text-xs text-content-tertiary mt-1">{t('apps_library_empty_hint')}</p>
          </div>
        ) : (
          <div className="space-y-2">
            {filtered.map((app) => {
              const isAdded = added.has(app.id)
              const isBusy = busy === app.id
              const key = keyOption(app)
              const login = hasLogin(app)
              const local = localOption(app)
              const out = outcome[app.id]
              const showKeyForm = keyForm === app.id && !!key
              const mixed = login && !!key

              return (
                <div key={app.id} className="rounded-card border border-default bg-surface px-3 py-2.5">
                  <div className="flex items-start gap-3">
                    <AppIcon app={app} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-content truncate">{appName(app)}</span>
                        {app.zn && app.zn !== app.n && (
                          <span className="text-[11px] text-content-tertiary truncate">{app.n}</span>
                        )}
                        <span className="flex-shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium bg-inset-2 text-content-tertiary">
                          {t(badgeKey(app))}
                        </span>
                      </div>
                      <p className="text-xs text-content-tertiary leading-relaxed mt-0.5 line-clamp-2">
                        {appSummary(app) || app.id}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      {isAdded ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-btn text-xs font-medium text-emerald-600 dark:text-emerald-400">
                          <CheckCircle2 size={13} />
                          {t('apps_library_connected')}
                        </span>
                      ) : showKeyForm ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void connect(app, key)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn text-xs font-medium text-accent-contrast bg-accent hover:bg-accent-hover cursor-pointer transition-colors disabled:opacity-50"
                        >
                          {isBusy && <Loader2 size={12} className="animate-spin" />}
                          {isBusy ? t('apps_library_connecting') : t('apps_library_save')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={!!busy}
                          onClick={() => {
                            if (login) void connect(app, (app.au || []).find((o) => o.k === 'link'))
                            else if (key) startKeyForm(app)
                            else if (local) {
                              setStepsFor(stepsFor === app.id ? null : app.id)
                              if (!local.st) void connect(app, local)
                            } else void connect(app)
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn text-xs font-medium text-accent bg-accent-soft hover:brightness-95 dark:hover:brightness-110 cursor-pointer transition-all disabled:opacity-50"
                        >
                          {isBusy && <Loader2 size={12} className="animate-spin" />}
                          {isBusy ? t('apps_library_connecting') : t('apps_library_connect')}
                        </button>
                      )}
                    </div>
                  </div>

                  {!isAdded && mixed && (
                    <div className="flex justify-end mt-1">
                      <button
                        type="button"
                        onClick={() => (showKeyForm ? setKeyForm(null) : startKeyForm(app))}
                        className="text-[11px] text-content-tertiary hover:text-accent cursor-pointer transition-colors"
                      >
                        {showKeyForm ? t('apps_library_back_login') : t('apps_library_use_key')}
                      </button>
                    </div>
                  )}

                  {showKeyForm && key && (key.f || []).length > 0 && (
                    <div className="mt-2.5 pt-2.5 border-t border-default space-y-2">
                      <p className="text-xs font-medium text-content-secondary">
                        {t('apps_library_key_title').replace('{name}', appName(app))}
                      </p>
                      {(key.f || []).map((field, index) => {
                        const fk = fieldKey(field, index)
                        return (
                          <div key={fk} className="space-y-1">
                            <div className="flex items-center gap-2">
                              <TextInput
                                value={values[valueKey(app.id, fk)] || ''}
                                spellCheck={false}
                                autoFocus={index === 0}
                                placeholder={field.ph || field.l}
                                className="flex-1 font-mono text-xs"
                                onChange={(e) =>
                                  setValues((prev) => ({ ...prev, [valueKey(app.id, fk)]: e.target.value }))
                                }
                              />
                              {key.du && (
                                <a
                                  href={key.du}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-btn text-[11px] text-accent hover:bg-accent-soft transition-colors flex-shrink-0"
                                >
                                  {t('apps_library_get_key')}
                                  <ExternalLink size={11} />
                                </a>
                              )}
                            </div>
                            {field.h && <p className="text-[11px] text-content-tertiary leading-relaxed">{field.h}</p>}
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {stepsFor === app.id && local?.st && (
                    <div className="mt-2.5 pt-2.5 border-t border-default">
                      <p className="text-xs font-medium text-content-secondary mb-1">{t('apps_library_steps_title')}</p>
                      <ol className="list-decimal pl-4 space-y-0.5 text-[11px] text-content-tertiary leading-relaxed">
                        {local.st.map((step, i) => (
                          <li key={i}>{step}</li>
                        ))}
                      </ol>
                      {local.du && (
                        <a
                          href={local.du}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 mt-1.5 text-[11px] text-accent hover:underline"
                        >
                          {t('apps_library_get_key')}
                          <ExternalLink size={11} />
                        </a>
                      )}
                      <div className="mt-2">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void connect(app, local)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn text-xs font-medium text-accent-contrast bg-accent hover:bg-accent-hover cursor-pointer transition-colors disabled:opacity-50"
                        >
                          {isBusy && <Loader2 size={12} className="animate-spin" />}
                          {t('apps_library_save')}
                        </button>
                      </div>
                    </div>
                  )}

                  {out && (
                    <div
                      className={`mt-2 flex items-start gap-1.5 text-[11px] leading-relaxed ${
                        out.kind === 'ok'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : out.kind === 'auth'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-danger'
                      }`}
                    >
                      {out.kind === 'ok' ? (
                        <CheckCircle2 size={12} className="mt-px flex-shrink-0" />
                      ) : out.kind === 'auth' ? (
                        <Loader2 size={12} className="mt-px flex-shrink-0" />
                      ) : (
                        <XCircle size={12} className="mt-px flex-shrink-0" />
                      )}
                      <span className="break-words">
                        {out.kind === 'ok'
                          ? out.tools
                            ? t('apps_library_ok').replace('{n}', String(out.tools))
                            : t('apps_library_ok_bare')
                          : out.kind === 'auth'
                            ? t('apps_library_auth')
                            : t('apps_library_failed').replace('{msg}', out.msg)}
                      </span>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </Modal>
  )
}

export default AppCatalogModal
