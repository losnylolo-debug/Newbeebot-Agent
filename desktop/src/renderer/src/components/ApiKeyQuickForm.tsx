import React, { useEffect, useMemo, useState } from 'react'
import { ArrowRight, CheckCircle2, Eye, EyeOff, KeyRound, Loader2 } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import apiClient from '../api/client'
import type { ConfigData, ModelsData } from '../types'
import { resolveModels } from '../pages/settings/modelsHelpers'

interface ApiKeyQuickFormProps {
  /** Called once the key has been stored and the chat capability is usable. */
  onSaved?: () => void
  /** Hide the short explanation under the field (for the compact dialog). */
  compact?: boolean
  className?: string
}

const labelOf = (l: unknown, fallback: string): string => {
  if (typeof l === 'string') return l || fallback
  const obj = l as { zh?: string; en?: string } | undefined
  return obj?.zh || obj?.en || fallback
}

// One-stop "paste your own API key and start chatting" form. Shared by the
// first-run guide page and the nav-rail shortcut, because the credential field
// buried under Settings > Models was the first thing new users could not find.
const ApiKeyQuickForm: React.FC<ApiKeyQuickFormProps> = ({ onSaved, compact, className = '' }) => {
  const navigate = useNavigate()
  const [models, setModels] = useState<ModelsData | null>(null)
  const [config, setConfig] = useState<ConfigData | null>(null)
  const [loading, setLoading] = useState(true)
  const [key, setKey] = useState('')
  const [visible, setVisible] = useState(false)
  const [saving, setSaving] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')

  const load = async () => {
    try {
      const [m, c] = await Promise.all([apiClient.getModels(), apiClient.getConfig()])
      setModels(m)
      setConfig(c)
    } catch {
      /* keep whatever we had — the form still lets the user try */
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const chat = models?.capabilities?.chat
  // The model the chat capability currently runs on; that is the provider the
  // pasted key belongs to (Inferway by default in this build).
  const provider = chat?.current_provider || config?.bot_type || ''
  const meta = useMemo(() => models?.providers?.find((p) => p.id === provider), [models, provider])
  const providerName = labelOf(meta?.label, provider || '模型服务商')
  const configured = !!meta?.configured
  const masked = meta?.api_key_masked || ''

  const save = async () => {
    const value = key.trim()
    if (!value || saving) return
    setSaving(true)
    setError('')
    setDone(false)
    try {
      const customId = meta?.custom_id || (provider.startsWith('custom:') ? provider.slice(7) : '')
      const res = customId
        ? await apiClient.modelsAction({
            action: 'set_custom_provider',
            id: customId,
            name: meta?.custom_name || providerName || 'custom',
            api_base: meta?.api_base || '',
            api_key: value,
          })
        : await apiClient.modelsAction({
            action: 'set_provider',
            provider_id: provider,
            api_key: value,
          })
      if (res?.status && res.status !== 'success') throw new Error(String(res.message || ''))
      // First run may have no chat model picked yet: point it at this provider
      // so the key just pasted is immediately the one in use.
      const currentModel = chat?.current_model || ''
      if (!currentModel || chat?.current_provider !== provider) {
        const first = resolveModels(models, provider, chat?.provider_models)[0]?.value || config?.model || ''
        if (first) {
          await apiClient.modelsAction({
            action: 'set_capability',
            capability: 'chat',
            provider_id: provider,
            model: first,
          })
        }
      }
      await load()
      setKey('')
      setDone(true)
      onSaved?.()
    } catch {
      setError('保存失败：请检查 Key 是否正确、网络是否可用，然后重试。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={className}>
      <div className="flex items-center gap-2 text-sm font-semibold text-content">
        <KeyRound size={16} className="text-amber-500" />
        填入你自己的 API Key，立刻开始运行模型
        {configured && (
          <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
            已配置
          </span>
        )}
      </div>

      {!compact && (
        <p className="mt-1.5 text-xs leading-relaxed text-content-secondary">
          新装默认模型是 <b className="font-semibold text-content">DeepSeek V4.1 Flash</b>
          （走 {providerName}）。把你在{' '}
          <a
            className="text-accent hover:underline"
            href="https://inferway.ai/r/C8EJGF7G"
            target="_blank"
            rel="noreferrer noopener"
          >
            inferway.ai
          </a>{' '}
          申请的 Key 粘贴到下面保存，就能直接对话；内置体验 Key 额度用完时也需要换成自己的 Key。
        </p>
      )}

      <div className="mt-3 flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1 min-w-0">
          <input
            type={visible ? 'text' : 'password'}
            value={key}
            onChange={(e) => {
              setKey(e.target.value.trim())
              setDone(false)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save()
            }}
            placeholder={configured && masked ? `当前：${masked}（粘贴新 Key 可替换）` : 'sk-...（粘贴你的 API Key）'}
            spellCheck={false}
            autoComplete="off"
            className="w-full h-10 rounded-btn border border-default bg-inset-2 pl-3 pr-10 text-sm font-mono text-content placeholder:text-content-tertiary focus:outline-none focus:border-accent"
          />
          <button
            type="button"
            onClick={() => setVisible((v) => !v)}
            aria-label={visible ? '隐藏 Key' : '显示 Key'}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-content-tertiary hover:text-content-secondary cursor-pointer"
          >
            {visible ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        </div>
        <button
          type="button"
          onClick={() => void save()}
          disabled={!key.trim() || saving || loading}
          className="h-10 px-4 rounded-btn bg-accent text-white text-sm font-semibold hover:bg-accent-hover disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer inline-flex items-center justify-center gap-1.5 flex-shrink-0"
        >
          {saving ? <Loader2 size={15} className="animate-spin" /> : <KeyRound size={15} />}
          {saving ? '保存中…' : '保存并启用'}
        </button>
      </div>

      {done && (
        <div className="mt-2.5 flex items-center gap-2 text-xs text-emerald-600 dark:text-emerald-400">
          <CheckCircle2 size={14} /> 已保存，模型已切换到你自己的 Key，现在可以直接对话了。
          <button
            type="button"
            onClick={() => {
              onSaved?.()
              navigate('/')
            }}
            className="text-accent hover:underline cursor-pointer inline-flex items-center gap-0.5"
          >
            开始对话 <ArrowRight size={12} />
          </button>
        </div>
      )}
      {error && <div className="mt-2.5 text-xs text-danger">{error}</div>}

      {!compact && (
        <div className="mt-2.5 text-[11px] text-content-tertiary">
          想换别的模型或填多个 Key？{' '}
          <button
            type="button"
            onClick={() => navigate('/settings?tab=models')}
            className="text-accent hover:underline cursor-pointer"
          >
            打开模型设置 <ArrowRight size={11} className="inline" />
          </button>
        </div>
      )}
    </div>
  )
}

export default ApiKeyQuickForm
