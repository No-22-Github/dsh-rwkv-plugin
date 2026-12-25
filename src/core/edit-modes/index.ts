import { DEFAULT_EDIT_MODE, type EditMode } from '../defaults.ts'

export const EDIT_MODES: readonly EditMode[] = ['tolerant', 'literal']

export function isEditMode(value: unknown): value is EditMode {
  return EDIT_MODES.some(mode => mode === value)
}

export function usesTolerantEditHook(mode: EditMode | undefined): boolean {
  return (mode ?? DEFAULT_EDIT_MODE) === 'tolerant'
}

/** True when a model-emitted edit call is a guaranteed no-op before touching disk. */
export function isNoopEditCall(dshName: string, args: Record<string, unknown>): boolean {
  if (dshName === 'edit') {
    const oldText = typeof args.old_string === 'string' ? args.old_string : args.old_text
    const newText = typeof args.new_string === 'string' ? args.new_string : args.new_text
    return typeof oldText === 'string' && typeof newText === 'string' && oldText === newText
  }
  return false
}
