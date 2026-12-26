import type { CloudConnectionDiagnosticsReport } from './types'

const sources = new Set([
  'connection check',
  'cloud sync',
  'photo upload',
  'review sync',
  'app network indicator',
])
const outcomes = new Set(['connected', 'failed', 'network_online', 'network_offline'])
const categories = new Set([
  'dns',
  'timeout',
  'tls',
  'refused',
  'interrupted',
  'invalid address',
  'server response',
  'HTTP response',
  'unexpected response',
  'network',
  'connected',
  'network indicator',
])
const services: Record<string, string> = {
  platform_google_drive: 'Volume Capture Google Drive',
  google_drive: 'Google Drive',
  dropbox: 'Dropbox',
}

function safeHost(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return 'not recorded'
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).host || 'not recorded'
  } catch {
    return 'not recorded'
  }
}

function safeTimestamp(value: unknown): string {
  if (typeof value !== 'string') return 'unknown time'
  const timestamp = new Date(value)
  return Number.isNaN(timestamp.getTime()) ? 'unknown time' : timestamp.toISOString()
}

function safeStatus(value: unknown): string {
  return value === 'connected' || value === 'offline' ? value : 'not confirmed'
}

function safeEvent(event: unknown): string | null {
  if (!event || typeof event !== 'object') return null
  const candidate = event as Record<string, unknown>
  if (typeof candidate.outcome !== 'string' || !outcomes.has(candidate.outcome)) return null
  const source = typeof candidate.source === 'string' && sources.has(candidate.source)
    ? candidate.source
    : 'unknown source'
  const category = typeof candidate.category === 'string' && categories.has(candidate.category)
    ? candidate.category
    : 'unknown'
  const details = [
    safeTimestamp(candidate.at),
    candidate.outcome,
    category,
    source,
  ]
  if (Number.isInteger(candidate.httpStatus) && (candidate.httpStatus as number) >= 100
    && (candidate.httpStatus as number) <= 599) {
    details.push(`HTTP ${candidate.httpStatus}`)
  }
  if (typeof candidate.errorCode === 'string'
    && /^(?:E[A-Z0-9_]{1,30}|ERR_[A-Z0-9_]{1,32}|UND_ERR_[A-Z0-9_]{1,32}|HTTP_[1-5]\d{2}|ABORT_ERR|TIMEOUTERROR|ABORTERROR)$/.test(candidate.errorCode)) {
    details.push(candidate.errorCode)
  }
  if (typeof candidate.service === 'string' && services[candidate.service]) {
    details.push(services[candidate.service])
  }
  details.push(`server ${safeHost(candidate.host)}`)
  if (Number.isInteger(candidate.occurrences) && (candidate.occurrences as number) > 1) {
    details.push(`repeated ${Math.min(candidate.occurrences as number, 999)} times`)
  }
  return `- ${details.join(' | ')}`
}

export function formatConnectionDiagnosticsReport(
  report: CloudConnectionDiagnosticsReport | null,
): string {
  const status = safeStatus(report?.status)
  const host = safeHost(report?.host)
  const checked = safeTimestamp(report?.lastCheckedAt)
  const events = Array.isArray(report?.events)
    ? report.events.slice(0, 12).map(safeEvent).filter((event): event is string => event !== null)
    : []

  return [
    'Volume Capture desktop connection report',
    `Status: ${status}`,
    `Server: ${host}`,
    `Last server check: ${checked}`,
    '',
    'Recent events (newest first):',
    ...(events.length ? events : ['- No connection events recorded']),
    '',
    'Excluded: sign-in tokens, URLs with paths or query strings, response bodies, photo names, and student details.',
  ].join('\n')
}
