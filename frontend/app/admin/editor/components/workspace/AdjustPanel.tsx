'use client'

import { useEffect, useState } from 'react'
import type { RecipeParams } from '../../lib/editor'
import {
  isGroupNeutral, resetGroup, setField, setWhiteBalance, snap,
  type Control, type CopyGroup, type CurveChannel, type Point, type RecipeSchema,
} from '../../lib/workspace'
import ToneCurve from './ToneCurve'

// Controls are generated from the server's recipe schema — the same table
// that validates recipes — so only engine-supported adjustments appear and
// ranges/defaults can't drift. `onChange` = live (draft) value while
// dragging; `onCommit` = the action is finished (pointer up, key up, Enter,
// blur) → one undo step, one saved version, one authoritative preview.
export default function AdjustPanel({ schema, params, neutral, asShot, disabled, onChange, onCommit }: {
  schema: RecipeSchema; params: RecipeParams; neutral: RecipeParams
  asShot: { temperature: number; tint: number } | null; disabled: boolean
  onChange: (p: RecipeParams) => void
  onCommit: (p?: RecipeParams, label?: string) => void
}) {
  const wb = params.whiteBalance
  const t = schema.whiteBalance

  function section(key: CopyGroup, label: string, body: React.ReactNode) {
    const neutralNow = isGroupNeutral(params, neutral, key)
    return (
      <details open className="group border-b border-[var(--pv-border)] py-2" key={key}>
        <summary className="flex items-center justify-between cursor-pointer list-none text-xs font-semibold text-[var(--pv-text)] select-none">
          <span><span className="inline-block mr-1 transition-transform group-open:rotate-90">›</span>{label}</span>
          {!neutralNow && (
            <button type="button" disabled={disabled} onClick={e => { e.preventDefault(); onCommit(resetGroup(params, neutral, key), `Reset ${label.toLowerCase()}`) }}
              className="text-[10px] font-normal text-[var(--pv-accent)] hover:underline disabled:opacity-50">Reset</button>
          )}
        </summary>
        <div className="mt-2 space-y-2">{body}</div>
      </details>
    )
  }

  return (
    <div>
      {section('whiteBalance', 'White balance', (
        <>
          <div className="flex gap-1" role="radiogroup" aria-label="White balance mode">
            {(['as_shot', 'custom'] as const).map(m => (
              <button key={m} type="button" role="radio" aria-checked={wb.mode === m} disabled={disabled}
                onClick={() => wb.mode !== m && onCommit(setWhiteBalance(params, m === 'custom'
                  ? { mode: 'custom', temperature: asShot?.temperature ?? 5500, tint: asShot ? Math.round(asShot.tint) : 0 } : { mode: 'as_shot' }))}
                className={`flex-1 px-2 py-1 text-[11px] rounded border ${wb.mode === m ? 'border-[var(--pv-accent)] text-[var(--pv-text)] bg-[var(--pv-accent-tint)]' : 'border-[var(--pv-border)] text-[var(--pv-muted)]'}`}>
                {m === 'as_shot' ? `As shot${asShot ? ` (≈${asShot.temperature} K)` : ''}` : 'Custom'}
              </button>
            ))}
          </div>
          <Slider control={{ key: 'temperature', label: t.temperature.label, min: t.temperature.min, max: t.temperature.max, step: t.temperature.step, unit: 'K', decimals: 0, default: asShot?.temperature ?? 5500 }}
            value={wb.temperature ?? asShot?.temperature ?? 5500} disabled={disabled} signed={false}
            onChange={v => onChange(setWhiteBalance(params, { mode: 'custom', temperature: v, tint: wb.mode === 'custom' ? wb.tint : Math.round(asShot?.tint ?? 0) }))}
            onCommit={onCommit} onReset={() => onCommit(setWhiteBalance(params, { mode: 'as_shot' }), 'White balance: as shot')} />
          <Slider control={{ key: 'tint', label: t.tint.label, min: t.tint.min, max: t.tint.max, step: t.tint.step, decimals: 0, default: 0 }}
            value={wb.mode === 'custom' ? wb.tint : Math.round(asShot?.tint ?? 0)} disabled={disabled}
            onChange={v => onChange(setWhiteBalance(params, { mode: 'custom', temperature: wb.temperature ?? asShot?.temperature ?? 5500, tint: v }))}
            onCommit={onCommit} onReset={() => onCommit(setWhiteBalance(params, { mode: 'as_shot' }), 'White balance: as shot')} />
          <p className="text-[10px] text-[var(--pv-muted)]">Applied to the RAW sensor data with this camera&apos;s colour matrix. A new temperature is decoded once, then cached.</p>
        </>
      ))}
      {schema.groups.map(g => section(g.key, g.label, g.controls.map(c => (
        <Slider key={c.key} control={c} value={(params[g.key] as Record<string, number>)[c.key]} disabled={disabled}
          onChange={v => onChange(setField(params, g.key, c.key, v))} onCommit={onCommit}
          onReset={() => onCommit(setField(params, g.key, c.key, c.default))} />
      ))))}
      {section('toneCurve', 'Tone curve', (
        <ToneCurve curves={params.toneCurve as Record<CurveChannel, Point[]>} channels={schema.toneCurve.channels} maxPoints={schema.toneCurve.maxPoints} disabled={disabled}
          onChange={(ch, pts) => onChange({ ...params, toneCurve: { ...params.toneCurve, [ch]: pts } })}
          onCommit={(ch, pts) => onCommit({ ...params, toneCurve: { ...params.toneCurve, [ch]: pts } })} />
      ))}
    </div>
  )
}

function Slider({ control: c, value, disabled, signed = true, onChange, onCommit, onReset }: {
  control: Control; value: number; disabled: boolean; signed?: boolean
  onChange: (v: number) => void; onCommit: () => void; onReset: () => void
}) {
  const [text, setText] = useState(String(value))
  const [editing, setEditing] = useState(false)
  useEffect(() => { if (!editing) setText(value.toFixed(c.decimals)) }, [value, editing, c.decimals])
  const id = `ctl-${c.key}`
  const changed = value !== c.default
  const display = `${signed && value > 0 ? '+' : ''}${value.toFixed(c.decimals)}`

  function commitText() {
    setEditing(false)
    const v = snap(Number(text), c)
    if (Number.isFinite(Number(text)) && v !== value) { onChange(v); setTimeout(onCommit, 0) }
    else setText(value.toFixed(c.decimals))
  }

  return (
    <div className="grid grid-cols-[1fr_auto] items-center gap-x-2">
      <label htmlFor={id} onDoubleClick={() => !disabled && changed && onReset()} title="Double-click to reset"
        className={`text-[11px] select-none ${changed ? 'text-[var(--pv-text)]' : 'text-[var(--pv-text-secondary)]'}`}>
        {c.label}{c.unit ? <span className="text-[var(--pv-muted)]"> ({c.unit})</span> : null}
      </label>
      <div className="flex items-center gap-1">
        <input aria-label={`${c.label} value`} disabled={disabled} inputMode="decimal"
          value={editing ? text : display}
          onFocus={() => { setEditing(true); setText(value.toFixed(c.decimals)) }}
          onChange={e => setText(e.target.value)} onBlur={commitText}
          onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { setEditing(false); (e.target as HTMLInputElement).blur() } }}
          className="w-14 text-right text-[11px] tabular-nums px-1 py-0.5 rounded border border-[var(--pv-border)]" />
        <button type="button" aria-label={`Reset ${c.label}`} disabled={disabled || !changed} onClick={onReset}
          className="w-4 text-[11px] text-[var(--pv-muted)] hover:text-[var(--pv-text)] disabled:invisible">↺</button>
      </div>
      <input id={id} type="range" min={c.min} max={c.max} step={c.step} value={value} disabled={disabled}
        onChange={e => onChange(snap(Number(e.target.value), c))}
        onPointerUp={() => onCommit()} onKeyUp={e => { if (e.key.startsWith('Arrow') || ['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) onCommit() }}
        className="col-span-2 w-full accent-[var(--pv-accent)]" />
    </div>
  )
}
