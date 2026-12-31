import React, { useEffect } from 'react'
import { X } from 'lucide-react'
import ApiKeyQuickForm from './ApiKeyQuickForm'

interface ApiKeyDialogProps {
  open: boolean
  onClose: () => void
}

// Small modal over the current page, opened from the always-visible
// 「填入 API Key」 entry in the nav rail — new users could not find the field
// under Settings > Models.
const ApiKeyDialog: React.FC<ApiKeyDialogProps> = ({ open, onClose }) => {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-[90] bg-black/60 flex items-center justify-center p-5"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-xl rounded-2xl border border-default bg-surface shadow-2xl p-5 sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭"
          className="absolute top-3.5 right-3.5 w-8 h-8 rounded-full bg-surface-2 text-content-secondary hover:bg-surface-3 hover:text-content inline-flex items-center justify-center cursor-pointer"
        >
          <X size={16} />
        </button>
        <ApiKeyQuickForm onSaved={onClose} />
        <p className="mt-4 pt-3 border-t border-subtle text-[11px] leading-relaxed text-content-tertiary">
          模型用量由服务商按实际 token 计费；Key 只保存在本机配置里，不会上传到其他地方。
          使用中遇到问题可发邮件到 losnylolo@gmail.com。
        </p>
      </div>
    </div>
  )
}

export default ApiKeyDialog
