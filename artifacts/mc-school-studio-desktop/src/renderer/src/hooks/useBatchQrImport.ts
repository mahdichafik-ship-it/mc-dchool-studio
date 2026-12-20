import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  BatchQrImportBatch,
  BatchQrImportBatchSummary,
  BatchQrImportCommitResult,
  BatchQrImportProgressEvent,
  Student,
} from '@shared/types'
import type { BatchQrImportStudent } from '@/components/BatchQrImportDialog'

function invokeBatchMutation(channel: string, args: unknown): Promise<unknown> {
  const invoke = window.api.invoke as unknown as (
    channel: string,
    args?: unknown,
  ) => Promise<unknown>
  return invoke(channel, args)
}

interface UseBatchQrImportOptions {
  projectId: number
  open: boolean
  students: Student[]
  onCommitted: () => Promise<unknown>
}

export function useBatchQrImport({
  projectId,
  open,
  students,
  onCommitted,
}: UseBatchQrImportOptions) {
  const [batches, setBatches] = useState<BatchQrImportBatchSummary[]>([])
  const [selectedBatch, setSelectedBatch] = useState<BatchQrImportBatch | null>(null)
  const [progress, setProgress] = useState<BatchQrImportProgressEvent | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const dialogStudents = useMemo<BatchQrImportStudent[]>(
    () => students.map((student) => ({
      id: student.id,
      name: `${student.firstName} ${student.lastName}`,
      generatedStudentId: student.generatedStudentId,
      className: student.className,
    })),
    [students],
  )

  const refreshBatches = useCallback(async () => {
    const result = await window.api.invoke('batchQrImport:list', { projectId })
    const nextBatches = result
    setBatches(nextBatches)
    return nextBatches
  }, [projectId])

  const selectBatch = useCallback(async (batchId: string) => {
    try {
      const result = await window.api.invoke('batchQrImport:get', { projectId, batchId })
      setSelectedBatch(result)
      setLoadError(null)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [projectId])

  useEffect(() => {
    const unsubscribe = window.api.on('batchQrImport:progress', (payload) => {
      setProgress(payload)
    })
    return unsubscribe
  }, [])

  useEffect(() => {
    if (!open) {
      setProgress(null)
      return
    }
    let active = true
    setLoading(true)
    setLoadError(null)
    void refreshBatches()
      .then((nextBatches) => {
        if (!active) return
        const preferred = nextBatches.find((batch) =>
          batch.status === 'review' || batch.status === 'partial' || batch.status === 'interrupted',
        ) ?? nextBatches[0]
        if (preferred) return selectBatch(preferred.id)
        setSelectedBatch(null)
      })
      .catch((error) => {
        if (active) {
          setLoadError(error instanceof Error ? error.message : String(error))
          console.error('Could not load saved QR import batches:', error)
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [open, refreshBatches, selectBatch])

  const runBusyAction = useCallback(async <T,>(action: () => Promise<T>): Promise<T> => {
    setBusy(true)
    try {
      return await action()
    } finally {
      setBusy(false)
    }
  }, [])

  const scanFolder = useCallback(async () => {
    setProgress(null)
    setLoadError(null)
    await runBusyAction(async () => {
      const result = await window.api.invoke('batchQrImport:scan', { projectId })
      if (!result) return
      await refreshBatches()
      await selectBatch(result.batchId)
    })
  }, [projectId, refreshBatches, runBusyAction, selectBatch])

  const updateBatch = useCallback(async (channel: string, args: Record<string, unknown>) => {
    const batchId = typeof args.batchId === 'string' ? args.batchId : selectedBatch?.id
    if (!batchId) throw new Error('Choose a batch before changing its review.')
    await runBusyAction(async () => {
      const result = await invokeBatchMutation(channel, { projectId, ...args, batchId })
      setSelectedBatch(result as BatchQrImportBatch)
      setLoadError(null)
      await refreshBatches()
    })
  }, [projectId, refreshBatches, runBusyAction, selectedBatch?.id])

  const commit = useCallback(async (): Promise<BatchQrImportCommitResult> => {
    if (!selectedBatch) throw new Error('Choose a batch before importing.')
    return runBusyAction(async () => {
      const result = await window.api.invoke('batchQrImport:commit', {
        projectId,
        batchId: selectedBatch.id,
      })
      try {
        const nextBatches = await refreshBatches()
        const next = nextBatches.find((batch) => batch.id === selectedBatch.id)
        if (next) await selectBatch(next.id)
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : String(error))
      }
      try {
        await onCommitted()
      } catch (error) {
        setLoadError(`Photos were imported, but the project view could not refresh: ${error instanceof Error ? error.message : String(error)}`)
      }
      return result
    })
  }, [onCommitted, projectId, refreshBatches, runBusyAction, selectBatch, selectedBatch])

  return {
    batches,
    selectedBatch,
    progress,
    loadError,
    busy: busy || loading,
    students: dialogStudents,
    selectBatch,
    scanFolder,
    assignItem: (itemId: number, studentId: number) => updateBatch('batchQrImport:assignItem', {
      batchId: selectedBatch?.id,
      itemId,
      studentId,
    }),
    assignSequence: (sequenceId: string, studentId: number) => updateBatch('batchQrImport:assignSequence', {
      batchId: selectedBatch?.id,
      sequenceId,
      studentId,
    }),
    confirmPortrait: (itemId: number) => updateBatch('batchQrImport:confirmPortrait', {
      batchId: selectedBatch?.id,
      itemId,
    }),
    setGroupPhoto: (itemId: number, isGroupPhoto: boolean) => updateBatch('batchQrImport:setGroupPhoto', {
      batchId: selectedBatch?.id,
      itemId,
      isGroupPhoto,
    }),
    setQrSlate: (itemId: number, isQrSlate: boolean) => updateBatch('batchQrImport:setQrSlate', {
      batchId: selectedBatch?.id,
      itemId,
      isQrSlate,
    }),
    splitBefore: (itemId: number, studentId: number) => updateBatch('batchQrImport:splitBefore', {
      batchId: selectedBatch?.id,
      itemId,
      studentId,
    }),
    mergeSequences: (sequenceIds: string[], studentId: number) => updateBatch('batchQrImport:mergeSequences', {
      batchId: selectedBatch?.id,
      sequenceIds,
      studentId,
    }),
    skipItem: (itemId: number) => updateBatch('batchQrImport:skipItem', {
      batchId: selectedBatch?.id,
      itemId,
    }),
    commit,
  }
}
