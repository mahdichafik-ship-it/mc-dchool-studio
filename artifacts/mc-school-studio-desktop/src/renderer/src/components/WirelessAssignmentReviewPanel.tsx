import { useMemo } from 'react'
import { AlertTriangle, Camera, CheckCircle2, Clock3, UserRoundCheck } from 'lucide-react'
import type { Photo } from '@/hooks/useApi'
import { cn } from '@/lib/utils'

interface Props {
  photos: Photo[]
  onAssign: (photo: Photo) => void
  nowMs: number
}

export function WirelessAssignmentReviewPanel({ photos, onAssign, nowMs }: Props) {
  const reviewPhotos = useMemo(() => photos
    .filter((photo) =>
      photo.wirelessAssignment?.state === 'pending'
      || photo.wirelessAssignment?.state === 'uncertain')
    .sort((left, right) =>
      Date.parse(left.capturedAt) - Date.parse(right.capturedAt)), [photos])
  const pendingCount = reviewPhotos.filter((photo) =>
    photo.wirelessAssignment?.state === 'pending').length
  const uncertainCount = reviewPhotos.filter((photo) =>
    photo.wirelessAssignment?.state === 'uncertain').length
  const oldestPendingAt = reviewPhotos
    .filter((photo) => photo.wirelessAssignment?.state === 'pending')
    .reduce((oldest, photo) => Math.min(oldest, Date.parse(photo.createdAt)), Number.POSITIVE_INFINITY)
  const oldestPendingAgeMs = Number.isFinite(oldestPendingAt)
    ? Math.max(0, nowMs - oldestPendingAt)
    : 0

  return (
    <details id="wireless-assignment-review" open={reviewPhotos.length > 0} className="rounded-md border border-amber-200 bg-white">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2.5 text-[10px] font-bold uppercase tracking-wider text-slate-700">
        <span className="flex min-w-0 items-center gap-2">
          <Camera className="size-4 shrink-0 text-amber-700" />
          <span className="truncate">Wireless assignment review</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5 normal-case tracking-normal">
          {pendingCount > 0 && (
            <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[9px] font-bold text-blue-800">
              {pendingCount} pending · oldest {Math.floor(oldestPendingAgeMs / 60_000)}m {Math.floor(oldestPendingAgeMs / 1_000) % 60}s
            </span>
          )}
          {uncertainCount > 0 && (
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[9px] font-bold text-amber-900">
              {uncertainCount} review
            </span>
          )}
          {reviewPhotos.length === 0 && (
            <span className="rounded-full bg-teal-50 px-2 py-0.5 text-[9px] font-bold text-teal-800">
              Clear
            </span>
          )}
        </span>
      </summary>

      <div className="space-y-2 border-t border-slate-100 px-2.5 py-2">
        <p className="text-[9px] leading-relaxed text-slate-500">
          Pending captures are held until the camera’s selection or QR timeline is safe to resolve.
          Uncertain captures are never assigned automatically.
        </p>
        {reviewPhotos.length === 0 ? (
          <div className="flex items-center gap-1.5 rounded bg-teal-50 px-2 py-2 text-[10px] text-teal-800">
            <CheckCircle2 className="size-3.5" />
            No pending or uncertain Wireless Spool captures.
          </div>
        ) : (
          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {reviewPhotos.map((photo) => {
              const assignment = photo.wirelessAssignment!
              const pending = assignment.state === 'pending'
              return (
                <article
                  key={photo.id}
                  className="flex gap-2 rounded-md border border-slate-200 bg-slate-50 p-2"
                  data-testid={`wireless-assignment-${photo.id}`}
                >
                  <div className="size-14 shrink-0 overflow-hidden rounded border border-slate-200 bg-white">
                    {photo.thumbnailData ? (
                      <img
                        src={photo.thumbnailData}
                        alt={`Preview of ${photo.fileName}`}
                        className="size-full object-cover"
                      />
                    ) : (
                      <div className="flex size-full items-center justify-center text-slate-400">
                        <Camera className="size-5" />
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {pending
                        ? <Clock3 className="size-3 shrink-0 text-blue-700" />
                        : <AlertTriangle className="size-3 shrink-0 text-amber-700" />}
                      <span className={cn(
                        'truncate text-[9px] font-extrabold uppercase tracking-wide',
                        pending ? 'text-blue-800' : 'text-amber-900',
                      )}>
                        {pending
                          ? assignment.reason.includes('marker was found')
                            ? 'Pending — sequence settling'
                            : 'Pending — waiting for QR'
                          : 'Uncertain — needs review'}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-[10px] font-semibold text-slate-800" title={photo.fileName}>
                      {photo.fileName}
                    </p>
                    <p className="mt-0.5 text-[9px] text-slate-500">
                      {assignment.cameraId.toUpperCase()} · {new Date(photo.capturedAt).toLocaleString()}
                    </p>
                    <p className="mt-0.5 line-clamp-2 text-[9px] leading-relaxed text-slate-500">
                      {assignment.reason}
                    </p>
                    <button
                      type="button"
                      onClick={() => onAssign(photo)}
                      className="mt-1 inline-flex items-center gap-1 rounded bg-teal-700 px-2 py-1 text-[9px] font-bold uppercase tracking-wide text-white hover:bg-teal-800"
                    >
                      <UserRoundCheck className="size-3" />
                      Assign manually
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>
    </details>
  )
}
