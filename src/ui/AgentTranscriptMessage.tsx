import { memo, type ReactNode } from 'react'
import type { AcpTranscriptEntry } from '../scripting/desktopAcpClient'

const fenceStart = /^ {0,3}(`{3,}|~{3,})(?:[^`~]*)$/
const fenceEnd = /^ {0,3}(`{3,}|~{3,})[\t ]*$/
const heading = /^ {0,3}#{1,6}[\t ]+(.+)$/
const listItem = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])[\t ]+(.*)$/
const inlineTokens = new RegExp([
  /\\([\\`*_])/,
  /`([^`\n]+)`/,
  /\*\*([^*\n]+)\*\*/,
  /(?<!\w)__([^_\n]+)__(?!\w)/,
  /(?<!\*)\*(?!\*)([^*\n]+)\*(?!\*)/,
  /(?<!\w)_([^_\n]+)_(?!\w)/,
].map((pattern) => pattern.source).join('|'), 'g')

function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = []
  let end = 0
  for (const match of text.matchAll(inlineTokens)) {
    const [token, escaped, code, bold, boldUnderline, italic, italicUnderline] = match
    const start = match.index
    parts.push(text.slice(end, start))
    if (escaped !== undefined) {
      parts.push(escaped)
    } else if (code !== undefined) {
      parts.push(<code key={start}>{code}</code>)
    } else if (bold !== undefined || boldUnderline !== undefined) {
      parts.push(<strong key={start}>{inline(bold ?? boldUnderline)}</strong>)
    } else {
      parts.push(<em key={start}>{inline(italic ?? italicUnderline)}</em>)
    }
    end = start + token.length
  }
  parts.push(text.slice(end))
  return parts
}

// Render common reply formatting directly as React elements. Unfinished inline
// markup stays visible as text, and a code fence can render before it closes.
function reply(text: string): ReactNode[] {
  const blocks: ReactNode[] = []
  const lines = text.split(/\r\n?|\n/)
  let index = 0

  while (index < lines.length) {
    const start = index
    const line = lines[index++]
    if (!line.trim()) continue

    const fence = line.match(fenceStart)?.[1]
    if (fence) {
      while (index < lines.length && !lines[index].match(fenceEnd)?.[1].startsWith(fence)) {
        index += 1
      }
      blocks.push(
        <pre key={start}><code>{lines.slice(start + 1, index).join('\n')}</code></pre>,
      )
      if (index < lines.length) index += 1
      continue
    }

    const title = line.match(heading)?.[1]
    if (title) {
      blocks.push(<h4 key={start}>{inline(title.replace(/[\t ]+#+[\t ]*$/, ''))}</h4>)
      continue
    }

    const firstItem = line.match(listItem)
    if (firstItem) {
      const ordered = firstItem[1] !== undefined
      const items = [<li key={start}>{inline(firstItem[2])}</li>]
      while (index < lines.length) {
        const item = lines[index].match(listItem)
        if (!item || (item[1] !== undefined) !== ordered) break
        items.push(<li key={index}>{inline(item[2])}</li>)
        index += 1
      }
      blocks.push(
        ordered
          ? <ol key={start} start={Number(firstItem[1])}>{items}</ol>
          : <ul key={start}>{items}</ul>,
      )
      continue
    }

    while (
      index < lines.length && lines[index].trim() &&
      !fenceStart.test(lines[index]) && !heading.test(lines[index]) && !listItem.test(lines[index])
    ) {
      index += 1
    }
    blocks.push(<p key={start}>{inline(lines.slice(start, index).join('\n'))}</p>)
  }

  return blocks
}

export default memo(function AgentTranscriptMessage({ entry }: { entry: AcpTranscriptEntry }) {
  const { role, text } = entry
  const className = `agent-session-message agent-session-message--${role}`
  if (role === 'thought') {
    return (
      <details className={className} data-agent-session-message={role}>
        <summary className="agent-session-role">Thinking</summary>
        <div className="agent-session-message-body">{text}</div>
      </details>
    )
  }
  return (
    <article className={className} data-agent-session-message={role}>
      <div className="agent-session-role">{role === 'user' ? 'You' : 'Agent'}</div>
      <div className="agent-session-message-body">
        {role === 'agent' ? reply(text) : text}
      </div>
    </article>
  )
})
