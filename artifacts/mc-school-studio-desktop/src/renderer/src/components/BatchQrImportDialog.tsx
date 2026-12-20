import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownToLine,
  Camera,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock3,
  FileImage,
  FolderOpen,
  GitMerge,
  Layers3,
  LoaderCircle,
  Search,
  ScanLine,
  Scissors,
  ShieldCheck,
  SkipForward,
  UserRound,
  X,
} from 'lucide-react'
import type {
  BatchQrImportBatch,
  BatchQrImportBatchSummary,
  BatchQrImportItem,
  BatchQrImportProgressEvent,
} from '@shared/types'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

export interface BatchQrImportStudent {
  id: number
  name: string
  generatedStudentId: string
  className: string
}

export interface BatchQrImportDialogProps {
  open: boolean
  projectName: string
  students: BatchQrImportStudent[]
  batches: BatchQrImportBatchSummary[]
  selectedBatch: BatchQrImportBatch | null
  progress: BatchQrImportProgressEvent | null
  loadError: string | null
  busy: boolean
  onClose: () => void
  onScanFolder: () => void | Promise<void>
  onSelectBatch: (batchId: string) => void
  onAssignItem: (itemId: number, studentId: number) => void
  onAssignSequence: (sequenceId: string, studentId: number) => void
  onConfirmPortrait: (itemId: number) => void
  onSetGroupPhoto: (itemId: number, isGroupPhoto: boolean) => void
  onSetQrSlate: (itemId: number, isQrSlate: boolean) => void
  onSplitBefore: (itemId: number, studentId: number) => void
  onMergeSequences: (sequenceIds: string[], studentId: number) => void
  onSkipItem: (itemId: number) => void
  onCommit: () => void | Promise<void>
}

const itemStatusLabel: Record<BatchQrImportItem['status'], string> = {
  ready: 'Ready',
  needs_review: 'Review',
  group_photo: 'Group photo',
  qr_slate: 'QR slate',
  duplicate: 'Duplicate',
  skipped: 'Skipped',
  imported: 'Imported',
  failed: 'Failed',
}

const qrStatusLabel: Record<BatchQrImportItem['qrStatus'], string> = {
  verified: 'QR verified',
  unscoped: 'QR unscoped',
  unknown: 'QR unknown',
  unreadable: 'QR unreadable',
  none: 'No QR',
}

function formatCaptureTime(value: string | null, source: BatchQrImportItem['timeSource']) {
  if (!value) return 'Time unavailable'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Time unavailable'
  const formatted = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date)
  return `${formatted} · ${source === 'exif' ? 'EXIF' : source === 'filename' ? 'filename' : 'no source'}`
}

function StatusPill({ status }: { status: BatchQrImportItem['status'] }) {
  const styles: Record<BatchQrImportItem['status'], string> = {
    ready: 'border-teal-200 bg-teal-50 text-teal-800',
    needs_review: 'border-amber-300 bg-amber-50 text-amber-900',
    group_photo: 'border-violet-200 bg-violet-50 text-violet-900',
    qr_slate: 'border-slate-300 bg-slate-100 text-slate-700',
    duplicate: 'border-orange-200 bg-orange-50 text-orange-800',
    skipped: 'border-slate-200 bg-slate-50 text-slate-500',
    imported: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    failed: 'border-red-200 bg-red-50 text-red-800',
  }
  return (
    <span className={cn('inline-flex items-center rounded border px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide', styles[status])}>
      {itemStatusLabel[status]}
    </span>
  )
}

function StudentSelect({
  students,
  value,
  onChange,
  disabled,
  className,
  ariaLabel,
}: {
  students: BatchQrImportStudent[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  className?: string
  ariaLabel: string
}) {
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      className={cn(
        'h-8 min-w-0 rounded-md border border-slate-300 bg-white px-2 text-[11px] font-medium text-slate-700 outline-none transition focus:border-teal-600 focus:ring-2 focus:ring-teal-700/15',
        className,
      )}
    >
      <option value="">Choose student…</option>
      {students.map((student) => (
        <option key={student.id} value={student.id}>
          {student.name} · {student.className || student.generatedStudentId}
        </option>
      ))}
    </select>
  )
}

function BatchQrImportItemRow({
  item,
  students,
  assignedStudentId,
  order,
  disabled,
  onAssign,
  onConfirmPortrait,
  onSetGroupPhoto,
  onSetQrSlate,
  onSplitBefore,
  onSkip,
}: {
  item: BatchQrImportItem
  students: BatchQrImportStudent[]
  assignedStudentId: string
  order: number
  disabled: boolean
  onAssign: (studentId: number) => void
  onConfirmPortrait: () => void
  onSetGroupPhoto: (isGroupPhoto: boolean) => void
  onSetQrSlate: (isQrSlate: boolean) => void
  onSplitBefore: (studentId: number) => void
  onSkip: () => void
}) {
  const canEdit = !disabled && item.status !== 'imported' && item.status !== 'skipped'
  const qrTone = item.qrStatus === 'verified'
    ? 'text-teal-800'
    : item.qrStatus === 'none'
      ? 'text-slate-500'
      : 'text-amber-800'

  return (
    <div className={cn(
      'grid grid-cols-[54px_minmax(0,1fr)] gap-2.5 border-t border-slate-100 px-3 py-2.5 first:border-t-0 sm:grid-cols-[54px_minmax(170px,1.15fr)_minmax(125px,.85fr)_auto] sm:items-center',
      item.manualOverride && 'bg-teal-50/55',
      (item.status === 'needs_review' || (item.status === 'ready' && !item.portraitConfirmed)) && 'bg-amber-50/35',
      item.status === 'group_photo' && 'bg-violet-50/50',
      item.status === 'skipped' && 'opacity-65',
    )}>
      <div className="relative size-[54px] overflow-hidden rounded border border-slate-200 bg-slate-100">
        {item.previewUrl ? (
          <img
            src={item.previewUrl}
            alt={`Preview of ${item.fileName}`}
            loading="lazy"
            decoding="async"
            className="size-full object-cover"
          />
        ) : (
          <div className="flex size-full items-center justify-center text-slate-400">
            <FileImage className="size-5" />
          </div>
        )}
        <span className={cn(
          'absolute bottom-0 inset-x-0 bg-slate-950/75 py-0.5 text-center text-[8px] font-extrabold tracking-wider text-white',
          item.fileRole === 'RAW' && 'bg-indigo-950/80',
        )}>{item.fileRole}</span>
      </div>

      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="shrink-0 font-mono text-[9px] font-bold text-slate-400">{String(order).padStart(2, '0')}</span>
          <span className="max-w-full truncate text-[11px] font-semibold text-slate-800" title={item.fileName}>{item.fileName}</span>
          <StatusPill status={item.status} />
          {item.manualOverride && (
            <span className="inline-flex items-center gap-1 rounded border border-teal-300 bg-teal-100 px-1.5 py-0.5 text-[8px] font-extrabold uppercase tracking-wide text-teal-900">
              <ShieldCheck className="size-3" /> Manual
            </span>
          )}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[9px] text-slate-500">
          <span className={cn('font-bold', qrTone)}>{qrStatusLabel[item.qrStatus]}</span>
          <span className="inline-flex items-center gap-1"><Clock3 className="size-3" />{formatCaptureTime(item.capturedAt, item.timeSource)}</span>
          {item.cameraLabel && <span>{item.cameraLabel}</span>}
        </div>
        <div className="mt-1 flex min-w-0 items-center gap-1 text-[10px]">
          {item.studentId !== null ? (
            <>
              <UserRound className={cn('size-3 shrink-0', item.manualOverride ? 'text-teal-800' : 'text-slate-400')} />
              <span className={cn('truncate', item.manualOverride ? 'font-bold text-teal-900' : 'font-medium text-slate-700')}>
                Assigned to {item.studentName || 'student'}
              </span>
            </>
          ) : item.suggestedStudentId !== null && item.suggestedStudentId !== undefined && item.suggestedStudentName ? (
            <>
              <AlertTriangle className="size-3 shrink-0 text-amber-700" />
              <span className="truncate font-semibold text-amber-900">
                Suggested for {item.suggestedStudentName}
              </span>
            </>
          ) : (
            <>
              <UserRound className="size-3 shrink-0 text-slate-400" />
              <span className="truncate font-medium text-slate-500">
                {item.studentName ? `Detected: ${item.studentName}` : 'No student assigned'}
              </span>
            </>
          )}
          {item.reason && <span className="truncate text-slate-500" title={item.reason}>· {item.reason}</span>}
          {!item.sourceAvailable && <span className="shrink-0 font-semibold text-red-700">Source unavailable</span>}
        </div>
      </div>

      <div className="col-start-2 flex flex-wrap items-center gap-1.5 sm:col-start-auto sm:justify-end">
        <StudentSelect
          students={students}
          value={assignedStudentId}
          onChange={(value) => value && onAssign(Number(value))}
          disabled={!canEdit || item.status === 'group_photo'}
          className="h-7 w-[155px] text-[10px]"
          ariaLabel={`Assign ${item.fileName} to student`}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canEdit || item.status === 'group_photo' || !assignedStudentId}
          onClick={() => assignedStudentId && onAssign(Number(assignedStudentId))}
          className="h-7 px-2 text-[9px]"
          title="Assign this image to the selected student"
        >
          Assign
        </Button>
        <Button
          type="button"
          variant={item.isQrSlate ? 'secondary' : 'ghost'}
          size="sm"
          disabled={!canEdit || item.status === 'group_photo' || item.fileRole === 'RAW'}
          onClick={() => onSetQrSlate(!item.isQrSlate)}
          className="h-7 px-2 text-[9px]"
          title={item.isQrSlate ? 'Mark as an ordinary photo' : 'Mark as a QR slate'}
        >
          {item.isQrSlate ? 'Ordinary photo' : 'QR slate'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!canEdit || item.status === 'group_photo' || !assignedStudentId || item.fileRole === 'RAW' || item.isQrSlate}
          onClick={() => assignedStudentId && onSplitBefore(Number(assignedStudentId))}
          className="h-7 px-2 text-[9px]"
          title="Start a new sequence before this photo"
        >
          <Scissors className="size-3" /> Split
        </Button>
        {item.status === 'group_photo' ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canEdit}
            onClick={() => onSetGroupPhoto(false)}
            className="h-7 border-violet-200 px-2 text-[9px] text-violet-900"
            title="Remove the group-photo mark; the image still requires review"
          >
            Unmark group
          </Button>
        ) : (
          <>
            {item.status === 'needs_review' && item.studentId !== null && !item.isQrSlate && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canEdit}
                onClick={onConfirmPortrait}
                className="h-7 border-teal-300 px-2 text-[9px] font-bold text-teal-900"
                title="Confirm this is an individual portrait for the assigned student"
              >
                <CheckCircle2 className="size-3" /> Confirm portrait
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!canEdit || item.fileRole === 'RAW' || item.isQrSlate}
              onClick={() => onSetGroupPhoto(true)}
              className="h-7 px-2 text-[9px] text-violet-900 hover:bg-violet-50"
              title="Keep this image out of individual student portraits"
            >
              Mark group
            </Button>
          </>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!canEdit}
          onClick={onSkip}
          className="h-7 px-2 text-[9px] text-slate-500 hover:text-red-700"
          title="Skip this photo"
        >
          <SkipForward className="size-3" /> Skip
        </Button>
      </div>
    </div>
  )
}

export function BatchQrImportDialog({
  open,
  projectName,
  students,
  batches,
  selectedBatch,
  progress,
  loadError,
  busy,
  onClose,
  onScanFolder,
  onSelectBatch,
  onAssignItem,
  onAssignSequence,
  onConfirmPortrait,
  onSetGroupPhoto,
  onSetQrSlate,
  onSplitBefore,
  onMergeSequences,
  onSkipItem,
  onCommit,
}: BatchQrImportDialogProps) {
  const [targetStudentId, setTargetStudentId] = useState('')
  const [selectedSequenceIds, setSelectedSequenceIds] = useState<string[]>([])
  const [expandedSequenceIds, setExpandedSequenceIds] = useState<string[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [actionError, setActionError] = useState<string | null>(null)
  const [scanStarted, setScanStarted] = useState(false)

  useEffect(() => {
    if (loadError) setActionError(loadError)
  }, [loadError])

  const sequences = selectedBatch?.sequences ?? []
  const sequencedItemIds = useMemo(
    () => new Set(sequences.flatMap((sequence) => sequence.items.map((item) => item.id))),
    [sequences],
  )
  const allUnsequencedItems = (selectedBatch?.items ?? []).filter((item) => !sequencedItemIds.has(item.id))
  const search = searchQuery.trim().toLocaleLowerCase()
  const visibleSequences = search
    ? sequences.filter((sequence) =>
      [sequence.studentName, sequence.suggestedStudentName, sequence.cameraLabel, ...sequence.items.map((item) => item.fileName)]
        .some((value) => value?.toLocaleLowerCase().includes(search)),
    )
    : sequences
  const unsequencedItems = search
    ? allUnsequencedItems.filter((item) =>
      [item.studentName, item.suggestedStudentName, item.cameraLabel, item.fileName, item.reason]
        .some((value) => value?.toLocaleLowerCase().includes(search)),
    )
    : allUnsequencedItems
  const readyCount = selectedBatch?.items.filter((item) =>
    item.fileRole === 'JPEG' && item.status === 'ready' && item.portraitConfirmed,
  ).length ?? 0
  const reviewCount = selectedBatch?.items.filter((item) =>
    item.status === 'needs_review'
    || item.status === 'failed'
    || (item.status === 'ready' && !item.portraitConfirmed),
  ).length ?? 0
  const groupPhotoCount = selectedBatch?.items.filter((item) =>
    item.fileRole === 'JPEG' && item.status === 'group_photo',
  ).length ?? 0
  const confirmedSlateCount = selectedBatch?.items.filter((item) =>
    item.isQrSlate && (item.status === 'qr_slate'
      || (item.status === 'failed' && (item.manualOverride || item.qrStatus === 'verified'))),
  ).length ?? 0
  const progressPercent = progress && progress.totalFiles > 0
    ? Math.min(100, Math.round((progress.processedFiles / progress.totalFiles) * 100))
    : 0
  const canCommit = Boolean(selectedBatch
    && (readyCount > 0 || confirmedSlateCount > 0 || groupPhotoCount > 0)
    && !busy
    && selectedBatch.status !== 'scanning'
    && selectedBatch.status !== 'importing')
  const commitButtonLabel = readyCount > 0 || confirmedSlateCount > 0
    ? `Commit ${readyCount} confirmed portraits${confirmedSlateCount > 0 ? ` + ${confirmedSlateCount} slates` : ''}`
    : `Save ${groupPhotoCount} group-photo holds`
  const targetStudent = targetStudentId ? Number(targetStudentId) : null

  useEffect(() => {
    setExpandedSequenceIds(selectedBatch?.sequences.slice(0, 3).map((sequence) => sequence.id) ?? [])
    setSelectedSequenceIds([])
    setSearchQuery('')
  }, [selectedBatch?.id])

  const runAction = async (action: () => void | Promise<void>, message: string) => {
    setActionError(null)
    try {
      await action()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : message)
    }
  }

  const toggleSequence = (sequenceId: string) => {
    setSelectedSequenceIds((current) =>
      current.includes(sequenceId) ? current.filter((id) => id !== sequenceId) : [...current, sequenceId],
    )
  }

  const handleScan = () => {
    setScanStarted(true)
    void runAction(onScanFolder, 'Folder scan could not be started. Try again.')
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Batch QR import"
      className="flex max-h-[94dvh] w-[min(1240px,calc(100vw-24px))] max-w-none flex-col overflow-hidden rounded-xl border border-slate-200 bg-[#f7f9f8] p-0 shadow-[0_24px_80px_rgba(15,35,31,.28)]"
    >
      <header className="flex shrink-0 items-start justify-between gap-4 border-b border-slate-200 bg-white px-5 py-4 sm:px-6">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[10px] font-extrabold uppercase tracking-[.16em] text-teal-800">
            <ScanLine className="size-4" /> Desktop import · {projectName}
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Confirm each individual portrait before import. Mark class or group images so they stay out of student folders.
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close batch QR import" className="rounded-md p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700">
          <X className="size-5" />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <section className="grid gap-3 border-b border-slate-200 bg-[#eef3f1] px-4 py-4 sm:grid-cols-[minmax(245px,.8fr)_minmax(0,1.7fr)] sm:px-6">
          <div className="rounded-lg border border-slate-200 bg-white p-3.5">
            <div className="flex items-center gap-2">
              <div className="flex size-8 items-center justify-center rounded-md bg-teal-50 text-teal-800"><FolderOpen className="size-4" /></div>
              <div>
                <p className="text-[11px] font-bold text-slate-800">Start from a camera card folder</p>
                <p className="text-[9px] text-slate-500">Scan local images and QR slates into a review batch.</p>
              </div>
            </div>
            <p className="mt-2 text-[9px] leading-relaxed text-slate-500">
              Use the project-aware QR shown in the capture workspace. Older QR codes without project details stay in review until you confirm them.
            </p>
            <Button
              type="button"
              onClick={handleScan}
              disabled={busy || students.length === 0}
              className="mt-3 h-9 w-full justify-center bg-teal-700 text-[10px] font-bold uppercase tracking-wider hover:bg-teal-800"
            >
              {busy && progress?.phase === 'scanning'
                ? <><LoaderCircle className="size-3.5 animate-spin" /> Scanning folder</>
                : <><FolderOpen className="size-3.5" /> Scan folder</>}
            </Button>
            {students.length === 0 && (
              <p className="mt-2 flex items-start gap-1.5 text-[9px] leading-relaxed text-amber-800">
                <AlertTriangle className="mt-px size-3 shrink-0" /> Add students to this project before assigning imported photos.
              </p>
            )}
            {scanStarted && !progress && busy && (
              <p className="mt-2 flex items-center gap-1.5 text-[9px] text-slate-500"><LoaderCircle className="size-3 animate-spin" /> Opening folder selection…</p>
            )}
            {progress && (
              <div className="mt-3 rounded-md border border-teal-100 bg-teal-50/70 p-2.5" aria-live="polite">
                <div className="flex items-center justify-between gap-2 text-[9px] font-bold text-teal-900">
                  <span className="capitalize">{progress.phase === 'staging' ? 'Preparing review' : progress.phase}</span>
                  <span>{progress.processedFiles.toLocaleString()} / {progress.totalFiles.toLocaleString()}</span>
                </div>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-teal-100">
                  <div className="h-full rounded-full bg-teal-700 transition-[width]" style={{ width: `${progressPercent}%` }} />
                </div>
                {progress.currentFileName && <p className="mt-1.5 truncate text-[9px] text-teal-800" title={progress.currentFileName}>{progress.currentFileName}</p>}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-3.5">
            <div className="mb-2 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Layers3 className="size-4 text-slate-600" />
                <h3 className="text-[11px] font-bold text-slate-800">Saved batches</h3>
                <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[9px] font-bold text-slate-600">{batches.length}</span>
              </div>
              {busy && !progress && <span className="text-[9px] text-slate-500">Updating…</span>}
            </div>
            {batches.length === 0 ? (
              <div className="flex min-h-[68px] items-center gap-2 rounded-md border border-dashed border-slate-200 bg-slate-50/70 px-3 text-[10px] text-slate-500">
                {busy ? <LoaderCircle className="size-4 animate-spin text-teal-700" /> : <FolderOpen className="size-4 text-slate-400" />}
                {busy ? 'Loading saved batches…' : 'No saved batches yet. Scan a folder to begin.'}
              </div>
            ) : (
              <div className="flex gap-2 overflow-x-auto pb-1">
                {batches.map((batch) => {
                  const active = batch.id === selectedBatch?.id
                  return (
                    <button
                      type="button"
                      key={batch.id}
                      onClick={() => { setActionError(null); setSelectedSequenceIds([]); onSelectBatch(batch.id) }}
                      disabled={busy}
                      className={cn(
                        'min-w-[190px] max-w-[250px] flex-1 rounded-md border p-2.5 text-left transition',
                        active ? 'border-teal-600 bg-teal-50 shadow-sm' : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[10px] font-bold text-slate-800" title={batch.sourceLabel}>{batch.sourceLabel}</span>
                        <span className={cn(
                          'shrink-0 rounded px-1.5 py-0.5 text-[8px] font-extrabold uppercase tracking-wide',
                          batch.status === 'partial' ? 'bg-amber-100 text-amber-900' :
                            batch.status === 'complete' ? 'bg-teal-100 text-teal-900' :
                              batch.status === 'interrupted' ? 'bg-red-100 text-red-800' :
                                'bg-slate-100 text-slate-600',
                        )}>{batch.status}</span>
                      </div>
                      <p className="mt-1 text-[9px] text-slate-500">
                        {batch.processedFiles}/{batch.totalFiles} files · {batch.needsReviewCount} review · {batch.groupPhotoCount} group
                      </p>
                      <p className="mt-0.5 truncate text-[9px] text-slate-400">{new Date(batch.updatedAt).toLocaleString()}</p>
                      {active && <span className="mt-1 inline-flex items-center gap-1 text-[9px] font-bold text-teal-800"><Check className="size-3" /> Open for review</span>}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </section>

        {actionError && (
          <div className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[10px] text-red-800 sm:mx-6" role="alert">
            <AlertCircle className="mt-px size-3.5 shrink-0" />
            <span className="flex-1">{actionError}</span>
            <button type="button" onClick={() => setActionError(null)} aria-label="Dismiss error"><X className="size-3.5" /></button>
          </div>
        )}

        {!selectedBatch ? (
          <div className="flex min-h-[280px] flex-col items-center justify-center px-6 py-12 text-center">
            {busy ? <LoaderCircle className="size-7 animate-spin text-teal-700" /> : <Camera className="size-8 text-slate-300" />}
            <h3 className="mt-3 text-sm font-bold text-slate-700">{busy ? 'Preparing batch review' : 'Choose a batch to review'}</h3>
            <p className="mt-1 max-w-sm text-[11px] leading-relaxed text-slate-500">
              {busy ? 'The latest folder scan or saved batch is loading.' : 'Saved batches can be resumed here. New scans never change tethered or FTP capture behavior.'}
            </p>
          </div>
        ) : (
          <>
            <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white/95 px-4 py-3 backdrop-blur sm:px-6">
              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                <div className="min-w-0">
                  <h3 className="truncate text-[12px] font-bold text-slate-900" title={selectedBatch.sourceLabel}>{selectedBatch.sourceLabel}</h3>
                  <p className="text-[9px] text-slate-500">{selectedBatch.totalFiles.toLocaleString()} files · batch {selectedBatch.id.slice(0, 8)}</p>
                </div>
                <div className="flex gap-1.5">
                  <span className="rounded border border-teal-200 bg-teal-50 px-2 py-1 text-[9px] font-bold text-teal-900">{readyCount} ready</span>
                  <span className={cn('rounded border px-2 py-1 text-[9px] font-bold', reviewCount ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-slate-200 bg-slate-50 text-slate-600')}>{reviewCount} in review</span>
                  {groupPhotoCount > 0 && <span className="rounded border border-violet-200 bg-violet-50 px-2 py-1 text-[9px] font-bold text-violet-900">{groupPhotoCount} group photos held</span>}
                  <span className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[9px] font-bold text-slate-600">{selectedBatch.importedCount} imported</span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    aria-label="Search students, files, or cameras"
                    placeholder="Search this batch…"
                    className="h-8 w-[190px] rounded-md border border-slate-300 bg-white pl-8 pr-2 text-[10px] text-slate-700 outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-700/15"
                  />
                </label>
                <StudentSelect
                  students={students}
                  value={targetStudentId}
                  onChange={setTargetStudentId}
                  className="w-[210px]"
                  ariaLabel="Choose a student for sequence actions"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || selectedSequenceIds.length < 2 || !targetStudent}
                  onClick={() => targetStudent && runAction(() => onMergeSequences(selectedSequenceIds, targetStudent), 'Selected sequences could not be merged.')}
                  className="h-8 text-[9px] font-bold uppercase tracking-wide"
                  title="Merge selected sequences under the chosen student"
                >
                  <GitMerge className="size-3.5" /> Merge {selectedSequenceIds.length || ''}
                </Button>
              </div>
            </div>

            {selectedBatch.status === 'partial' && (
              <div className="flex items-start gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-[10px] text-amber-900 sm:px-6">
                <AlertTriangle className="mt-px size-3.5 shrink-0" />
                <p><strong>Partial batch.</strong> Only portraits you confirmed can be imported. Unreviewed files and group-photo holds stay out of student folders.</p>
              </div>
            )}
            {selectedBatch.status === 'interrupted' && (
              <div className="flex items-start gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-[10px] text-amber-900 sm:px-6">
                <AlertTriangle className="mt-px size-3.5 shrink-0" />
                <p><strong>Interrupted scan.</strong> Review staged files and resume scanning with a new folder scan if needed.</p>
              </div>
            )}

            {sequences.length === 0 && allUnsequencedItems.length === 0 ? (
              <div className="mx-4 my-5 flex min-h-[180px] flex-col items-center justify-center rounded-lg border border-dashed border-slate-300 bg-white text-center sm:mx-6">
                <CheckCircle2 className="size-7 text-teal-700" />
                <p className="mt-2 text-[11px] font-bold text-slate-700">This batch has no items to review</p>
                <p className="mt-1 text-[10px] text-slate-500">It may already be imported or the source folder was empty.</p>
              </div>
            ) : (
              <div className="space-y-3 px-4 py-4 sm:px-6">
                {visibleSequences.map((sequence, index) => {
                  const selected = selectedSequenceIds.includes(sequence.id)
                  const expanded = search.length > 0 || expandedSequenceIds.includes(sequence.id)
                  const readyInSequence = sequence.items.filter((item) =>
                    item.fileRole === 'JPEG' && item.status === 'ready' && item.portraitConfirmed,
                  ).length
                  const reviewInSequence = sequence.items.filter((item) =>
                    item.status === 'needs_review'
                    || item.status === 'failed'
                    || (item.status === 'ready' && !item.portraitConfirmed),
                  ).length
                  const groupInSequence = sequence.items.filter((item) =>
                    item.fileRole === 'JPEG' && item.status === 'group_photo',
                  ).length
                  return (
                    <section key={sequence.id} className={cn(
                      'overflow-hidden rounded-lg border bg-white shadow-[0_1px_2px_rgba(16,35,31,.04)]',
                      selected ? 'border-teal-500 ring-1 ring-teal-500/20' : 'border-slate-200',
                    )}>
                      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/80 px-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <input
                            type="checkbox"
                            aria-label={`Select sequence ${index + 1} for merge`}
                            checked={selected}
                            disabled={busy}
                            onChange={() => toggleSequence(sequence.id)}
                            className="size-3.5 accent-teal-700"
                          />
                          <button
                            type="button"
                            onClick={() => setExpandedSequenceIds((current) =>
                              current.includes(sequence.id)
                                ? current.filter((id) => id !== sequence.id)
                                : [...current, sequence.id],
                            )}
                            aria-label={`${expanded ? 'Collapse' : 'Expand'} sequence ${index + 1}`}
                            aria-expanded={expanded}
                            className="rounded p-0.5 hover:bg-slate-200"
                          >
                            <ChevronRight className={cn('size-3.5 shrink-0 text-slate-400 transition-transform', expanded && 'rotate-90')} />
                          </button>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              <h4 className="text-[10px] font-extrabold uppercase tracking-wider text-slate-800">Sequence {String(index + 1).padStart(2, '0')}</h4>
                              {sequence.cameraLabel && <span className="text-[9px] text-slate-500">{sequence.cameraLabel}</span>}
                              <span className="text-[9px] text-slate-400">{sequence.items.length} images</span>
                              <span className="text-[9px] font-semibold text-teal-800">{readyInSequence} ready</span>
                              {reviewInSequence > 0 && <span className="text-[9px] font-semibold text-amber-800">{reviewInSequence} review</span>}
                              {groupInSequence > 0 && <span className="text-[9px] font-semibold text-violet-800">{groupInSequence} group held</span>}
                            </div>
                            <p className={cn(
                              'mt-0.5 truncate text-[10px]',
                              sequence.studentId !== null ? 'font-bold text-teal-900' :
                                sequence.suggestedStudentId !== null && sequence.suggestedStudentId !== undefined && sequence.suggestedStudentName
                                  ? 'font-semibold text-amber-900'
                                  : 'text-slate-500',
                            )}>
                              {sequence.studentId !== null
                                ? `Assigned to ${sequence.studentName || 'student'}`
                                : sequence.suggestedStudentId !== null && sequence.suggestedStudentId !== undefined && sequence.suggestedStudentName
                                  ? `Suggested for ${sequence.suggestedStudentName}`
                                  : 'Student not identified'}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <StudentSelect
                            students={students}
                            value={targetStudentId}
                            onChange={setTargetStudentId}
                            className="h-7 w-[165px] text-[10px]"
                            ariaLabel={`Choose student to assign sequence ${index + 1}`}
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy || !targetStudent}
                            onClick={() => targetStudent && runAction(() => onAssignSequence(sequence.id, targetStudent), 'Sequence could not be assigned.')}
                            className="h-7 px-2 text-[9px]"
                          >
                            <UserRound className="size-3" /> Assign sequence
                          </Button>
                        </div>
                      </header>
                      {expanded && sequence.items.map((item, itemIndex) => (
                        <BatchQrImportItemRow
                          key={item.id}
                          item={item}
                          students={students}
                          assignedStudentId={targetStudentId || (item.studentId !== null ? String(item.studentId) : '') || (item.suggestedStudentId ? String(item.suggestedStudentId) : '')}
                          order={itemIndex + 1}
                          disabled={busy}
                          onAssign={(studentId) => runAction(() => onAssignItem(item.id, studentId), 'Photo could not be assigned.')}
                          onConfirmPortrait={() => runAction(() => onConfirmPortrait(item.id), 'Portrait confirmation failed.')}
                          onSetGroupPhoto={(isGroupPhoto) => runAction(() => onSetGroupPhoto(item.id, isGroupPhoto), 'Group-photo status could not be changed.')}
                          onSetQrSlate={(isQrSlate) => runAction(() => onSetQrSlate(item.id, isQrSlate), 'QR slate status could not be changed.')}
                          onSplitBefore={(studentId) => runAction(() => onSplitBefore(item.id, studentId), 'Sequence could not be split.')}
                          onSkip={() => runAction(() => onSkipItem(item.id), 'Photo could not be skipped.')}
                        />
                      ))}
                    </section>
                  )
                })}

                {unsequencedItems.length > 0 && (
                  <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
                    <header className="flex items-center gap-2 border-b border-slate-100 bg-amber-50/70 px-3 py-2.5">
                      <AlertTriangle className="size-3.5 text-amber-800" />
                      <h4 className="text-[10px] font-extrabold uppercase tracking-wider text-slate-800">Unsequenced photos</h4>
                      <span className="text-[9px] text-slate-500">{unsequencedItems.length} files</span>
                    </header>
                    {unsequencedItems.map((item, itemIndex) => (
                      <BatchQrImportItemRow
                        key={item.id}
                        item={item}
                        students={students}
                        assignedStudentId={targetStudentId || (item.studentId !== null ? String(item.studentId) : '') || (item.suggestedStudentId ? String(item.suggestedStudentId) : '')}
                        order={itemIndex + 1}
                        disabled={busy}
                        onAssign={(studentId) => runAction(() => onAssignItem(item.id, studentId), 'Photo could not be assigned.')}
                        onConfirmPortrait={() => runAction(() => onConfirmPortrait(item.id), 'Portrait confirmation failed.')}
                        onSetGroupPhoto={(isGroupPhoto) => runAction(() => onSetGroupPhoto(item.id, isGroupPhoto), 'Group-photo status could not be changed.')}
                        onSetQrSlate={(isQrSlate) => runAction(() => onSetQrSlate(item.id, isQrSlate), 'QR slate status could not be changed.')}
                        onSplitBefore={(studentId) => runAction(() => onSplitBefore(item.id, studentId), 'Sequence could not be split.')}
                        onSkip={() => runAction(() => onSkipItem(item.id), 'Photo could not be skipped.')}
                      />
                    ))}
                  </section>
                )}
                {search && visibleSequences.length === 0 && unsequencedItems.length === 0 && (
                  <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-8 text-center text-[10px] text-slate-500">
                    No students, files, or cameras match “{searchQuery.trim()}”.
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-white px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-2 text-[9px] leading-relaxed text-slate-500">
          {reviewCount > 0 || groupPhotoCount > 0 ? <AlertTriangle className="size-3.5 shrink-0 text-amber-700" /> : <ShieldCheck className="size-3.5 shrink-0 text-teal-700" />}
          <span>
            {selectedBatch
              ? reviewCount > 0 || groupPhotoCount > 0
                ? `${reviewCount} item${reviewCount === 1 ? '' : 's'} still need review; ${groupPhotoCount} group photo${groupPhotoCount === 1 ? '' : 's'} stay out of student folders. Only confirmed portraits and QR slates are committed.`
                : 'Only portraits you confirmed are imported. Confirmed QR slates are archived separately.'
              : 'Choose a saved batch or scan a folder to continue.'}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button type="button" variant="outline" onClick={onClose} className="h-8 px-3 text-[10px]" disabled={busy}>
            Close
          </Button>
          <Button
            type="button"
            disabled={!canCommit}
            onClick={() => void runAction(onCommit, 'Ready photos could not be committed.')}
            className="h-8 bg-teal-700 px-3 text-[10px] font-bold uppercase tracking-wide hover:bg-teal-800"
            title={canCommit ? 'Import confirmed portraits, archive QR slates, and retain group-photo holds' : 'No confirmed portraits, QR slates, or group-photo holds can be committed yet'}
          >
            {busy && progress?.phase === 'importing'
              ? <><LoaderCircle className="size-3.5 animate-spin" /> Committing</>
              : <><ArrowDownToLine className="size-3.5" /> {commitButtonLabel}</>}
          </Button>
        </div>
      </footer>
    </Dialog>
  )
}
