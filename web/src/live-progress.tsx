import { useEffect, useRef, useState } from 'react'
import './live-progress.css'
import type { DisplayProgressEvent } from '../../src/web/contracts'

export function LiveOutput({ id, taskId, runId }: { id: string; taskId: string; runId: string }) {
  const [events, setEvents] = useState<DisplayProgressEvent[]>([])
  const [connection, setConnection] = useState('CONNECTING')
  const [truncated, setTruncated] = useState(false)
  const output = useRef<HTMLPreElement>(null)
  useEffect(() => { if (output.current) output.current.scrollTop = output.current.scrollHeight }, [events])
  useEffect(() => {
    setEvents([])
    const stream = new EventSource(`/api/tasks/${id}/subscribe`)
    stream.onopen = () => setConnection('CONNECTED')
    stream.onerror = () => setConnection('RECONNECTING - task state unchanged')
    stream.addEventListener('reset', () => setEvents([]))
    stream.addEventListener('progress', event => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as { events: DisplayProgressEvent[]; truncated: boolean }
        const incoming = data.events.filter(item => item.taskId === taskId && item.runId === runId)
        setEvents(current => [...current, ...incoming.filter(item => !current.some(prior => prior.sequence === item.sequence))].slice(-128))
        setTruncated(data.truncated)
      } catch { setConnection('INVALID_DISPLAY_EVENT') }
    })
    return () => stream.close()
  }, [id, taskId, runId])
  return <section className="live-output"><h2>Streaming / Display channel</h2><p>{connection} / UNTRUSTED PREVIEW / no approval authority</p>
    <div className="live-states">{(['SUPERVISOR', 'EXECUTOR'] as const).map(role => {
      const latest = events.slice().reverse().find(event => event.role === role)
      return <span key={role}>{role}: {latest?.phase ?? 'NOT_STARTED'} {latest?.code ?? ''}</span>
    })}</div>
    {truncated && <p>Bounded preview: earlier events were discarded; trusted results are unaffected.</p>}
    <pre ref={output} aria-label="Live model output">{events.filter(event => event.phase !== 'delta' || event.text).map(event => `[${event.role}]${event.outputIndex !== undefined ? ` [part ${event.outputIndex}:${event.contentIndex}]` : ''} ${event.phase}${event.code ? ` ${event.code}` : ''}${event.text ? ` ${event.text}` : ''}\n`).join('')}</pre>
  </section>
}
