import { useId } from 'react'
import { SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Segmented pill toggle shared by settings panels. */
export function Segment<T extends string>(props: {
  label: string
  value: T
  options: readonly (readonly [T, string])[]
  onChange: (value: T) => void
  disabled?: boolean
}) {
  return (
    <SegmentedControl {...props} id={useId()} className="rwkv-segment"
      options={props.options.map(([value, label]) => ({ value, label }))} />
  )
}
