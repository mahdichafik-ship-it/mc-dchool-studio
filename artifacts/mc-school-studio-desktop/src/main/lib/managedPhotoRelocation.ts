import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import type { getDb } from '../db'
import { settingsTable } from '../db/schema.ts'

type DesktopDb = ReturnType<typeof getDb>
type Move = { from: string; to: string }
export type PhotoPathMap = Map<string, string>

function isWithin(root: string, filePath: string): boolean {
  const rel = relative(resolve(root), resolve(filePath))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && !isAbsolute(rel)
}

function uniqueDestination(destinationDir: string, sourcePath: string, reserved: Set<string>, desiredFileName?: string): string {
  const name = desiredFileName?.trim() || basename(sourcePath)
  if (basename(name) !== name || name === '.' || name === '..') throw new Error('Invalid photo name')
  const available = (path: string) => !reserved.has(path.normalize('NFC').toLowerCase()) && !existsSync(path)
  const initial = join(destinationDir, name)
  if (available(initial)) return initial
  const extensionIndex = name.lastIndexOf('.')
  const stem = extensionIndex > 0 ? name.slice(0, extensionIndex) : name
  const extension = extensionIndex > 0 ? name.slice(extensionIndex) : ''
  for (let suffix = 2; ; suffix++) {
    const candidate = join(destinationDir, `${stem}-${suffix}${extension}`)
    if (available(candidate)) return candidate
  }
}

// A hard link reserves the new path without overwriting another capture or
// copying the original. Do not fall back to an overwriting rename.
function moveExclusive(from: string, to: string) {
  linkSync(from, to)
  try { unlinkSync(from) } catch (error) {
    unlinkSync(to)
    throw error
  }
}

function reverseMoves(moves: Move[]): boolean {
  let restored = true
  for (const move of [...moves].reverse()) {
    try {
      if (existsSync(move.to) && !existsSync(move.from)) {
        mkdirSync(dirname(move.from), { recursive: true })
        moveExclusive(move.to, move.from)
      } else if (existsSync(move.to) || !existsSync(move.from)) {
        restored = false
      }
    } catch {
      restored = false
    }
  }
  return restored
}

/**
 * Move app-managed originals within PHOTOS, then commit every new database
 * path. The caller deletes the journal in the same transaction as that update.
 */
export async function relocateManagedPhotoFiles(
  db: DesktopDb,
  photosDir: string,
  sourcePaths: string[],
  destinationDir: string,
  commit: (pathMap: PhotoPathMap, journalKey: string) => void,
  destinationFileNames: Map<string, string> = new Map(),
): Promise<PhotoPathMap> {
  const root = realpathSync(photosDir)
  if (!isWithin(photosDir, destinationDir)) throw new Error('Invalid managed destination')
  const reserved = new Set<string>()
  const uniquePaths = [...new Set(sourcePaths.map((path) => resolve(path)))]
  for (const path of uniquePaths) {
    if (!existsSync(path)) throw new Error(`Managed photo is missing: ${basename(path)}`)
    if (!isWithin(photosDir, path) || !isWithin(root, realpathSync(path)) || !lstatSync(path).isFile()) {
      throw new Error('This project file is outside its managed photo folder; it was not moved.')
    }
  }

  mkdirSync(destinationDir, { recursive: true })
  if (!isWithin(root, realpathSync(destinationDir))) throw new Error('Invalid managed destination')
  const moves: Move[] = []
  const pathMap: PhotoPathMap = new Map()
  for (const sourcePath of uniquePaths) {
    if (resolve(dirname(sourcePath)) === resolve(destinationDir)) {
      pathMap.set(sourcePath, sourcePath)
      continue
    }
    const destinationPath = uniqueDestination(
      destinationDir,
      sourcePath,
      reserved, destinationFileNames.get(sourcePath),
    )
    reserved.add(destinationPath.normalize('NFC').toLowerCase())
    moves.push({ from: sourcePath, to: destinationPath })
    pathMap.set(sourcePath, destinationPath)
  }

  const journalKey = `managed_photo_move:${randomUUID()}`
  db.insert(settingsTable).values({
    key: journalKey,
    value: JSON.stringify({ moves }),
  }).run()

  const completed: Move[] = []
  try {
    for (const move of moves) {
      moveExclusive(move.from, move.to)
      completed.push(move)
    }
    commit(pathMap, journalKey)
    return pathMap
  } catch (error) {
    const restored = reverseMoves(completed)
    if (restored) db.delete(settingsTable).where(eq(settingsTable.key, journalKey)).run()
    throw error
  }
}
