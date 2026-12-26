import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendConnectionEvent,
  classifyHttpConnectionStatus,
  classifyConnectionFailure,
  getSafeConnectionHost,
  inferConnectionService,
  makeNetworkIndicatorEvent,
  MAX_CLOUD_CONNECTION_EVENTS,
} from '../src/main/lib/connectionDiagnostics.ts'
import { formatConnectionDiagnosticsReport } from '../src/shared/connectionDiagnosticsReport.ts'
import type { CloudConnectionDiagnosticEvent, CloudConnectionDiagnosticsReport } from '../src/shared/types.ts'

test('classifies a nested Node DNS lookup failure', () => {
  const dnsError = Object.assign(new Error('getaddrinfo EAI_AGAIN volumecapture.net'), {
    code: 'EAI_AGAIN',
  })
  const fetchError = Object.assign(new TypeError('fetch failed'), { cause: dnsError })

  assert.deepEqual(classifyConnectionFailure(fetchError), {
    category: 'dns',
    message: 'The Mac could not look up the server address (DNS lookup failed).',
    errorCode: 'EAI_AGAIN',
  })
})

test('classifies timeout and TLS failures without exposing raw error text', () => {
  const timeout = Object.assign(new Error('operation took too long'), { code: 'ETIMEDOUT' })
  const tls = Object.assign(new Error('certificate rejected'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })

  assert.equal(classifyConnectionFailure(timeout).category, 'timeout')
  assert.equal(classifyConnectionFailure(tls).category, 'tls')
  assert.equal(classifyConnectionFailure(tls).message, 'The secure connection could not be established.')
})

test('records server HTTP failures without copying response bodies', () => {
  const serverFailure = classifyHttpConnectionStatus(503)
  const wrappedFailure = classifyConnectionFailure(new Error('HTTP 503: private response detail'))

  assert.equal(serverFailure.category, 'server response')
  assert.equal(serverFailure.errorCode, 'HTTP_503')
  assert.equal(wrappedFailure.category, 'server response')
  assert.doesNotMatch(wrappedFailure.message, /private response detail/)
})

test('records only the host, not credentials, paths, or query strings', () => {
  assert.equal(
    getSafeConnectionHost('https://studio:secret@volumecapture.net/private/path?token=secret'),
    'volumecapture.net',
  )
  assert.equal(getSafeConnectionHost('not a URL'), null)
})

test('bounds event history and distinguishes network hints from server checks', () => {
  const events: CloudConnectionDiagnosticEvent[] = []
  const at = '2026-12-25T20:00:00.000Z'
  let bounded = events
  for (let index = 0; index < MAX_CLOUD_CONNECTION_EVENTS + 3; index++) {
    bounded = appendConnectionEvent(bounded, {
      at,
      outcome: 'failed',
      source: 'connection check',
      category: `timeout-${index}`,
      message: 'The connection timed out.',
      host: 'volumecapture.net',
    })
  }
  const indicator = makeNetworkIndicatorEvent(false, 'volumecapture.net', at)

  assert.equal(bounded.length, MAX_CLOUD_CONNECTION_EVENTS)
  assert.equal(indicator.outcome, 'network_offline')
  assert.match(indicator.message, /does not confirm the cloud server is reachable|no network connection/)
})

test('coalesces repeated failures without losing their first and latest time', () => {
  const first = appendConnectionEvent([], {
    at: '2026-12-25T20:00:00.000Z',
    outcome: 'failed',
    source: 'connection check',
    category: 'dns',
    message: 'DNS lookup failed.',
    host: 'volumecapture.net',
    errorCode: 'EAI_AGAIN',
  })
  const repeated = appendConnectionEvent(first, {
    at: '2026-12-25T20:00:15.000Z',
    outcome: 'failed',
    source: 'connection check',
    category: 'dns',
    message: 'DNS lookup failed.',
    host: 'volumecapture.net',
    errorCode: 'EAI_AGAIN',
  })

  assert.equal(repeated.length, 1)
  assert.equal(repeated[0].firstAt, '2026-12-25T20:00:00.000Z')
  assert.equal(repeated[0].at, '2026-12-25T20:00:15.000Z')
  assert.equal(repeated[0].occurrences, 2)
})

test('infers only a provider label from an error and does not retain raw text', () => {
  assert.equal(inferConnectionService(new Error('Dropbox upload failed with HTTP 503: private text')), 'dropbox')
  assert.equal(inferConnectionService(new Error('Google Drive backup failed')), 'google_drive')
  assert.equal(inferConnectionService(new Error('unrelated network error')), undefined)
})

test('keeps Dropbox and Google Drive failures as separate events', () => {
  const dropbox: CloudConnectionDiagnosticEvent = {
    at: '2026-12-25T20:00:00.000Z',
    outcome: 'failed',
    source: 'photo upload',
    category: 'server response',
    message: 'A server returned HTTP 503.',
    host: 'volumecapture.net',
    service: 'dropbox',
    httpStatus: 503,
  }
  const googleDrive = { ...dropbox, service: 'google_drive' as const }

  assert.equal(appendConnectionEvent([dropbox], googleDrive).length, 2)
})

test('copies only allowlisted connection details and excludes raw message content', () => {
  const report: CloudConnectionDiagnosticsReport = {
    status: 'offline',
    host: 'https://volumecapture.net/private?token=secret',
    lastCheckedAt: '2026-12-26T10:00:00.000Z',
    lastConnectedAt: null,
    events: [{
      at: '2026-12-26T10:00:00.000Z',
      outcome: 'failed',
      source: 'photo upload',
      category: 'server response',
      message: 'Student name / private response body',
      host: 'volumecapture.net',
      httpStatus: 503,
      errorCode: 'HTTP_503',
      service: 'google_drive',
      occurrences: 2,
    }],
  }
  const text = formatConnectionDiagnosticsReport(report)

  assert.match(text, /Server: volumecapture\.net/)
  assert.match(text, /Google Drive/)
  assert.match(text, /HTTP 503/)
  assert.match(text, /repeated 2 times/)
  assert.doesNotMatch(text, /private|token=secret|student name/i)
})
