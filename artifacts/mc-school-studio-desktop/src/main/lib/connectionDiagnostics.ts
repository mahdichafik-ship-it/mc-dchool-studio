import type {
  CloudConnectionDiagnosticEvent,
  CloudConnectionDiagnosticService,
  CloudConnectionDiagnosticSource,
} from '../../shared/types'

export const MAX_CLOUD_CONNECTION_EVENTS = 40

export type ConnectionFailureCategory =
  | 'dns'
  | 'timeout'
  | 'tls'
  | 'refused'
  | 'interrupted'
  | 'invalid address'
  | 'server response'
  | 'HTTP response'
  | 'unexpected response'
  | 'network'

export interface ConnectionFailureSummary {
  category: ConnectionFailureCategory
  message: string
  errorCode?: string
}

function collectErrorDetails(error: unknown): Array<{ name?: string; message?: string; code?: string }> {
  const details: Array<{ name?: string; message?: string; code?: string }> = []
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const candidate = current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown }
    details.push({
      name: typeof candidate.name === 'string' ? candidate.name : undefined,
      message: typeof candidate.message === 'string' ? candidate.message : undefined,
      code: typeof candidate.code === 'string' ? candidate.code : undefined,
    })
    current = candidate.cause
  }
  return details
}

export function classifyConnectionFailure(error: unknown): ConnectionFailureSummary {
  const details = collectErrorDetails(error)
  const codes = details.map((detail) => detail.code?.toUpperCase()).filter(Boolean) as string[]
  const names = details.map((detail) => detail.name?.toLowerCase()).filter(Boolean) as string[]
  const messages = details.map((detail) => detail.message?.toLowerCase()).filter(Boolean) as string[]
  const errorCode = codes[0] ?? names.find((name) =>
    name.includes('timeout') || name.includes('abort'))?.toUpperCase()
  const allText = [...codes, ...names, ...messages].join(' ')
  const httpStatusMatch = allText.match(/\bHTTP\s+(\d{3})\b/i)

  if (httpStatusMatch) return classifyHttpConnectionStatus(Number(httpStatusMatch[1]))
  if (/\b(ENOTFOUND|EAI_AGAIN|EAI_FAIL|EAI_NODATA)\b/i.test(allText)) {
    return { category: 'dns', message: 'The Mac could not look up the server address (DNS lookup failed).', errorCode }
  }
  if (/\b(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ABORT_ERR)\b/i.test(allText)
    || names.some((name) => name.includes('timeout') || name.includes('abort'))) {
    return { category: 'timeout', message: 'The connection timed out before the server responded.', errorCode }
  }
  if (/\b(ERR_INVALID_URL|ERR_INVALID_PROTOCOL)\b/i.test(allText)
    || messages.some((message) => message.includes('invalid url'))) {
    return { category: 'invalid address', message: 'The saved server address is not a valid web address.', errorCode }
  }
  if (/\b(CERT|TLS|SSL|ERR_TLS|ERR_SSL)\w*\b/i.test(allText)) {
    return { category: 'tls', message: 'The secure connection could not be established.', errorCode }
  }
  if (/\bECONNREFUSED\b/i.test(allText)) {
    return { category: 'refused', message: 'The server refused the connection.', errorCode }
  }
  if (/\b(ECONNRESET|EPIPE|UND_ERR_SOCKET|ENETUNREACH|EHOSTUNREACH)\b/i.test(allText)) {
    return { category: 'interrupted', message: 'The network connection was interrupted before the server responded.', errorCode }
  }
  return {
    category: 'network',
    message: 'The app could not reach the server before receiving an HTTP response.',
    errorCode,
  }
}

export function classifyHttpConnectionStatus(status: number): ConnectionFailureSummary {
  if (status >= 200 && status < 300) {
    return {
      category: 'unexpected response',
      message: 'The server responded, but the app could not confirm a valid desktop session.',
      errorCode: `HTTP_${status}`,
    }
  }
  if (status === 401) {
    return {
      category: 'HTTP response',
      message: 'Volume Capture rejected the desktop sign-in (HTTP 401).',
      errorCode: 'HTTP_401',
    }
  }
  if (status >= 500) {
    return {
      category: 'server response',
      message: `A server responded, but the request failed with HTTP ${status}.`,
      errorCode: `HTTP_${status}`,
    }
  }
  return {
    category: 'HTTP response',
    message: `Volume Capture responded with HTTP ${status}.`,
    errorCode: `HTTP_${status}`,
  }
}

export function inferConnectionService(error: unknown): CloudConnectionDiagnosticService | undefined {
  const text = collectErrorDetails(error)
    .flatMap((detail) => [detail.message, detail.code])
    .filter(Boolean)
    .join(' ')
  if (/platform google drive|volume capture.{0,24}google drive/i.test(text)) return 'platform_google_drive'
  if (/google drive/i.test(text)) return 'google_drive'
  if (/dropbox/i.test(text)) return 'dropbox'
  return undefined
}

export function getSafeConnectionHost(apiUrl: string | null | undefined): string | null {
  if (!apiUrl) return null
  try {
    return new URL(apiUrl).host || null
  } catch {
    return null
  }
}

export function appendConnectionEvent(
  events: CloudConnectionDiagnosticEvent[],
  event: CloudConnectionDiagnosticEvent,
): CloudConnectionDiagnosticEvent[] {
  const previous = events[0]
  if (
    event.outcome === 'failed'
    && previous?.outcome === 'failed'
    && previous.source === event.source
    && previous.category === event.category
    && previous.host === event.host
    && previous.service === event.service
    && previous.httpStatus === event.httpStatus
    && previous.errorCode === event.errorCode
  ) {
    return [{
      ...event,
      firstAt: previous.firstAt ?? previous.at,
      occurrences: (previous.occurrences ?? 1) + 1,
    }, ...events.slice(1)]
  }
  return [event, ...events].slice(0, MAX_CLOUD_CONNECTION_EVENTS)
}

export function makeNetworkIndicatorEvent(
  online: boolean,
  host: string | null,
  at = new Date().toISOString(),
): CloudConnectionDiagnosticEvent {
  return {
    at,
    outcome: online ? 'network_online' : 'network_offline',
    source: 'app network indicator' satisfies CloudConnectionDiagnosticSource,
    category: 'network indicator',
    message: online
      ? 'Electron reported that a network is available; this does not confirm the cloud server is reachable.'
      : 'Electron reported that the app has no network connection.',
    host,
  }
}
