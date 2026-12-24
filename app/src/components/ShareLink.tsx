import { useState } from 'react'

/** The poll's link: polls are unlisted, so voters reach a poll only through it. */
export function ShareLink({ path }: { path: string }) {
  const url = `${window.location.origin}${path}`
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      // No clipboard permission: the link stays selectable in the field.
      setCopied(false)
    }
  }
  return (
    <div className="input-group">
      <input className="input" readOnly value={url} aria-label="Poll link" onFocus={(e) => e.currentTarget.select()} />
      <button type="button" className="btn secondary" onClick={() => void copy()}>
        {copied ? 'Copied' : 'Copy link'}
      </button>
    </div>
  )
}
