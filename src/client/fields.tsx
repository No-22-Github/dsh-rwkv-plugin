// Reusable form field primitives for the RWKV settings page.

import { Button, Checkbox, IconChevronDownOutlineRegular, Input, Menu, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useId, useState, type ReactNode } from 'react'

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export function Field(props: { label: string; hint?: ReactNode; wide?: boolean; children: ReactNode }) {
  return (
    <label className={props.wide ? 'rwkv-field rwkv-wide' : 'rwkv-field'}>
      <span className="rwkv-label">{props.label}</span>
      {props.children}
      {props.hint ? <p className="rwkv-hint">{props.hint}</p> : null}
    </label>
  )
}

export function TextInput(props: {
  value: string | undefined
  onChange: (value: string) => void
  placeholder?: string
  type?: string
  disabled?: boolean
  list?: string
}) {
  return (
    <Input
      type={props.type ?? 'text'} value={props.value ?? ''} placeholder={props.placeholder} list={props.list}
      disabled={props.disabled} spellCheck={false} autoComplete="off"
      onChange={event => props.onChange(event.target.value)}
    />
  )
}

/** Numbers are edited as text so a half-typed "0." survives; the parsed value is reported when valid. */
export function NumberInput(props: {
  value: number | undefined
  onChange: (value: number | undefined) => void
  placeholder?: string
  disabled?: boolean
}) {
  const [text, setText] = useState(props.value === undefined ? '' : String(props.value))
  return (
    <Input
      inputMode="decimal" value={text} placeholder={props.placeholder} disabled={props.disabled}
      onChange={event => {
        const next = event.target.value
        setText(next)
        const parsed = Number(next)
        if (next.trim() === '') props.onChange(undefined)
        else if (Number.isFinite(parsed)) props.onChange(parsed)
      }}
    />
  )
}

export function ComboInput(props: {
  value: string | undefined
  options: readonly string[]
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  align?: 'start' | 'end'
}) {
  const [open, setOpen] = useState(false)
  const value = props.value ?? ''
  const trimmed = value.trim()
  const exactMatch = props.options.includes(trimmed)
  const filtered = trimmed === '' || exactMatch
    ? props.options
    : props.options.filter(item => item.toLowerCase().includes(trimmed.toLowerCase()))
  const visibleOptions = filtered.length > 0 ? filtered : props.options
  const hasOptions = props.options.length > 0 && !props.disabled
  const showMenu = open && hasOptions

  return (
    <Menu
      portal align={props.align} minWidthFromAnchor maxVisibleRows={7}
      open={showMenu} onClose={() => setOpen(false)}
      items={visibleOptions.map(id => ({ id, label: id }))}
      selectedId={trimmed}
      onSelect={id => { props.onChange(id); setOpen(false) }}
      anchor={(
        <div className="rwkv-combo">
          <Input
            role="combobox" aria-expanded={showMenu} aria-haspopup="menu"
            value={value} placeholder={props.placeholder} disabled={props.disabled}
            autoComplete="off" spellCheck={false}
            onFocus={() => setOpen(hasOptions)} onClick={() => setOpen(hasOptions)}
            onChange={event => { props.onChange(event.target.value); setOpen(hasOptions) }}
            onKeyDown={event => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setOpen(hasOptions)
              if (event.key === 'Home' || event.key === 'End') event.stopPropagation()
            }}
          />
          {hasOptions ? (
            <button type="button" className="rwkv-combo-toggle" aria-label="展开模型列表"
              aria-expanded={showMenu} onClick={() => setOpen(current => !current)}>
              <IconChevronDownOutlineRegular size={12} />
            </button>
          ) : null}
        </div>
      )}
    />
  )
}

export function SelectInput<T extends string>(props: {
  label?: string
  value: T | ''
  options: readonly (readonly [T | '', string])[]
  onChange: (value: T | '') => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const selected = props.options.find(([value]) => value === props.value)
  return (
    <Menu
      portal autoFocus align={props.label ? 'end' : 'start'} minWidthFromAnchor open={open && !props.disabled}
      items={props.options.map(([id, label]) => ({ id, label }))}
      selectedId={props.value}
      onClose={() => setOpen(false)}
      onSelect={id => {
        setOpen(false)
        const option = props.options.find(([value]) => value === id)
        if (option) props.onChange(option[0])
      }}
      anchor={(
        <button type="button" className="rwkv-select-trigger" aria-label={props.label}
          aria-haspopup="menu" aria-expanded={open && !props.disabled} disabled={props.disabled}
          onClick={() => setOpen(!open)}>
          <span className="rwkv-select-value">{selected?.[1]}</span>
          <IconChevronDownOutlineRegular size={12} />
        </button>
      )}
    />
  )
}

export const Check = Checkbox

export function PreferenceRow({ label, hint, hintId, children }: {
  label: string; hint: string; hintId?: string; children: ReactNode
}) {
  return (
    <div className="rwkv-preference">
      <div>
        <span>{label}</span>
        <p id={hintId} className="rwkv-hint">{hint}</p>
      </div>
      {children}
    </div>
  )
}

export function Toggle({ hint, ...props }: { label: string; hint: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void }) {
  const id = useId()
  return (
    <PreferenceRow label={props.label} hint={hint} hintId={id}>
      <Switch {...props} describedBy={id} />
    </PreferenceRow>
  )
}

export function HeadersInput(props: {
  value: Record<string, string> | undefined
  onChange: (value: Record<string, string> | undefined, error?: string) => void
  disabled?: boolean
}) {
  const [text, setText] = useState(() => props.value && Object.keys(props.value).length > 0 ? JSON.stringify(props.value, null, 2) : '')
  return (
    <textarea
      className="rwkv-input" value={text} disabled={props.disabled} spellCheck={false}
      placeholder={'{"CF-Access-Client-Id": "…", "CF-Access-Client-Secret": "…"}'}
      onChange={event => {
        setText(event.target.value)
        if (event.target.value.trim() === '') return props.onChange(undefined)
        try {
          const parsed: unknown = JSON.parse(event.target.value)
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('需要一个 JSON 对象')
          props.onChange(Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)])))
        } catch (cause) {
          props.onChange(undefined, `请求头不是有效的 JSON：${cause instanceof Error ? cause.message : String(cause)}`)
        }
      }}
    />
  )
}

export function EditorActions(props: {
  error?: string | undefined
  busy: boolean
  canSave: boolean
  onCancel: () => void
  onSave: () => void
}) {
  return (
    <div className="rwkv-editor-actions">
      {props.error ? <p className="rwkv-error">{props.error}</p> : null}
      <Button variant="outline" disabled={props.busy} onClick={props.onCancel}>取消</Button>
      <Button variant="primary" disabled={props.busy || !props.canSave} onClick={props.onSave}>
        {props.busy ? '保存中…' : '保存'}
      </Button>
    </div>
  )
}

export function DeleteServerFile(props: {
  id: string
  busy: boolean
  deleting?: string
  setDeleting: (id: string | undefined) => void
  remove: (id: string) => Promise<void>
}) {
  const { id, busy, deleting, setDeleting, remove } = props
  if (deleting !== id) {
    return <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(id)}>删除</Button>
  }
  return (
    <span className="rwkv-actions">
      <Button size="sm" variant="ghost" onClick={() => setDeleting(undefined)}>取消</Button>
      <Button size="sm" variant="outline" className="rwkv-danger" disabled={busy}
        onClick={() => { void remove(id) }}>从服务器删除</Button>
    </span>
  )
}
