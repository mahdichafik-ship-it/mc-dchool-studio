import { realpathSync, existsSync, mkdirSync, linkSync, unlinkSync, lstatSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

export interface SqliteSchemaDatabase {
  pragma(source: string): unknown
  exec(source: string): void
  prepare?: (source: string) => {
    all?: (...params: unknown[]) => Array<Record<string, unknown>>
    run?: (...params: unknown[]) => unknown
  }
}

/**
 * Recover a photo-folder move interrupted by process exit. The journal is
 * removed only after the files and database paths agree again.
 */
export function recoverManagedPhotoMoveJournals(sqlite: SqliteSchemaDatabase, photosDir: string): void {
  const journals = sqlite.prepare?.(
    "SELECT key, value FROM settings WHERE key LIKE 'managed_photo_move:%'",
  )?.all?.() ?? []
  const hasStoredPath = sqlite.prepare?.(`
    SELECT EXISTS(
      SELECT 1 FROM photos WHERE file_path = ?
      UNION ALL SELECT 1 FROM image_files WHERE stored_path = ?
      UNION ALL SELECT 1 FROM group_capture_files WHERE stored_path = ?
    ) AS found
  `)
  const deleteJournal = sqlite.prepare?.('DELETE FROM settings WHERE key = ?')

  for (const journal of journals) {
    const key = String(journal.key ?? '')
    let moves: Array<{ from: string; to: string }>
    try {
      const parsed = JSON.parse(String(journal.value ?? '{}')) as { moves?: unknown }
      if (!Array.isArray(parsed.moves)) throw new Error('Move list is missing')
      moves = parsed.moves.filter((move): move is { from: string; to: string } =>
        Boolean(move && typeof move === 'object'
          && typeof (move as { from?: unknown }).from === 'string'
          && typeof (move as { to?: unknown }).to === 'string'))
      if (moves.length !== parsed.moves.length) throw new Error('Move list is invalid')
    } catch (error) {
      console.error(`[Storage] Could not read interrupted photo move ${key}`, error)
      continue
    }

    // Never follow stale journal entries outside the current managed root.
    const managed = (path: string) => {
      try {
        return resolve(path).startsWith(resolve(photosDir) + '/')
          && realpathSync(dirname(path)).startsWith(realpathSync(photosDir) + '/')
          && (!existsSync(path) || lstatSync(path).isFile())
      } catch { return false }
    }
    if (moves.some(move => !managed(move.from) || !managed(move.to))) continue
    const committed = moves.some((move) => {
      const rows = hasStoredPath?.all?.(move.to, move.to, move.to) ?? []
      return Number(rows[0]?.found ?? 0) === 1
    })
    let recovered = true
    const orderedMoves = committed ? moves : [...moves].reverse()
    for (const move of orderedMoves) {
      const source = committed ? move.from : move.to
      const destination = committed ? move.to : move.from
      if (existsSync(source) && !existsSync(destination)) {
        try {
          mkdirSync(dirname(destination), { recursive: true })
          linkSync(source, destination)
          unlinkSync(source)
        } catch (error) {
          console.error(`[Storage] Could not recover photo path ${source}`, error)
          recovered = false
        }
      } else if (existsSync(source) && existsSync(destination)) {
        // Interrupted between the exclusive link and unlink. Only finish
        // when both names still identify the very same file.
        try {
          const a = lstatSync(source, { bigint: true })
          const b = lstatSync(destination, { bigint: true })
          if (a.isFile() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino) unlinkSync(source)
          else recovered = false
        } catch { recovered = false }
      } else if (!existsSync(destination)) {
        recovered = false
      }
    }
    if (recovered) deleteJournal?.run?.(key)
  }
}

export function ensureColumn(
  sqlite: SqliteSchemaDatabase,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = sqlite.pragma(`table_info(${table})`) as Array<{ name?: unknown }>
  if (columns.some((item) => item.name === column)) return
  sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

export function ensureLegacyColumns(sqlite: SqliteSchemaDatabase): void {
  const migrations: ReadonlyArray<readonly [string, string, string]> = [
    ['photos', 'upload_status', 'TEXT'],
    ['photos', 'file_url', 'TEXT'],
    ['projects', 'cloud_id', 'INTEGER'],
    ['classes', 'cloud_id', 'INTEGER'],
    ['classes', 'name_sync_pending', 'INTEGER NOT NULL DEFAULT 0'],
    ['students', 'cloud_id', 'INTEGER'],
    ['students', 'class_sync_pending', 'INTEGER NOT NULL DEFAULT 0'],
    ['students', 'email', 'TEXT'],
    ['students', 'phone', 'TEXT'],
    ['students', 'secondary_email', 'TEXT'],
    ['students', 'school_id', 'TEXT'],
    ['students', 'guardian_first_name', 'TEXT'],
    ['students', 'guardian_last_name', 'TEXT'],
    ['students', 'company', 'TEXT'],
    ['students', 'address_line_1', 'TEXT'],
    ['students', 'address_line_2', 'TEXT'],
    ['students', 'city', 'TEXT'],
    ['students', 'state_province', 'TEXT'],
    ['students', 'zip_postal_code', 'TEXT'],
    ['students', 'country', 'TEXT'],
    ['students', 'contact_note', 'TEXT'],
    ['students', 'job_title', 'TEXT'],
    ['students', 'office_location', 'TEXT'],
    ['students', 'photo_session', 'TEXT'],
    ['students', 'capture_notes', 'TEXT'],
    ['projects', 'finished_at', 'TEXT'],
    ['projects', 'sync_status', "TEXT NOT NULL DEFAULT 'active'"],
    ['projects', 'sync_completed_files', 'INTEGER NOT NULL DEFAULT 0'],
    ['projects', 'sync_total_files', 'INTEGER NOT NULL DEFAULT 0'],
    ['projects', 'sync_failed_files', 'INTEGER NOT NULL DEFAULT 0'],
    ['projects', 'sync_error', 'TEXT'],
    ['projects', 'project_type', "TEXT NOT NULL DEFAULT 'school'"],
    ['projects', 'photo_storage_policy_version', 'INTEGER NOT NULL DEFAULT 1'],
    ['projects', 'archived_at', 'TEXT'],
    ['projects', 'local_files_deleted_at', 'TEXT'],
  ]
  for (const [table, column, definition] of migrations) {
    ensureColumn(sqlite, table, column, definition)
  }
  // Releases before the durable sync lifecycle only wrote finished_at after a
  // successful cloud handoff. Treat those rows as fully synced, while an
  // interrupted sync is made explicitly retryable. The guards make this safe
  // to run on every start.
  sqlite.exec(`UPDATE projects SET project_type = 'school' WHERE project_type IS NULL OR project_type NOT IN ('school', 'corporate');
    UPDATE projects
    SET sync_status = 'synced'
    WHERE finished_at IS NOT NULL AND sync_status = 'active';
    UPDATE projects
    SET sync_status = 'active'
    WHERE sync_status IS NULL OR sync_status NOT IN ('active', 'finished_local', 'syncing', 'sync_failed', 'synced')
    ;
    UPDATE projects
    SET
      sync_status = 'sync_failed',
      sync_error = COALESCE(sync_error, 'Cloud sync was interrupted. Reconnect and retry Upload & Finish.')
    WHERE sync_status = 'syncing'
  `)
}

/**
 * Repair old local rosters before installing the SQLite authority index.
 * Keeping the lowest row id preserves the canonical subject and all foreign
 * keys/captures; only later duplicate codes are changed.
 */
export function ensureStudentIdentityConstraint(sqlite: SqliteSchemaDatabase): void {
  let reassigned = 0
  let duplicateGroups = 0
  const countedGroups = new Set<string>()
  const statement = sqlite.prepare?.(`
    SELECT id, project_id, generated_student_id
    FROM students
    ORDER BY project_id ASC, id ASC
  `)
  const rows = statement?.all?.() ?? []
  if (rows.length > 0 && statement?.all) {
    const usedByProject = new Map<number, Set<string>>()
    for (const row of rows) {
      const projectId = Number(row.project_id)
      const id = Number(row.id)
      const value = String(row.generated_student_id ?? '').normalize('NFKC').trim()
      const key = value.toLocaleLowerCase()
      const used = usedByProject.get(projectId) ?? new Set<string>()
      if (!used.has(key)) {
        used.add(key)
        usedByProject.set(projectId, used)
        continue
      }
      const groupKey = `${projectId}\u0000${key}`
      if (!countedGroups.has(groupKey)) {
        countedGroups.add(groupKey)
        duplicateGroups += 1
      }
      let replacement = ''
      do {
        replacement = randomBytes(16).toString('hex').slice(0, 7).toUpperCase()
      } while (used.has(replacement.toLocaleLowerCase()))
      used.add(replacement.toLocaleLowerCase())
      sqlite.prepare?.(
        `UPDATE students
         SET generated_student_id = ?, simple_qr = NULL, json_qr = NULL, updated_at = datetime('now')
         WHERE id = ?`,
      )?.run?.(replacement, id)
      reassigned += 1
    }
  } else {
    // Test doubles and very old adapters may not expose prepare(). The update
    // is still idempotent and leaves row/capture identity untouched.
    sqlite.exec(`
      UPDATE students
      SET generated_student_id = 'REPAIRED-' || project_id || '-' || id,
          simple_qr = NULL,
          json_qr = NULL
      WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY project_id, lower(trim(generated_student_id))
            ORDER BY id
          ) AS duplicate_number
          FROM students
        ) WHERE duplicate_number > 1
      );
    `)
  }
  sqlite.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_students_project_generated_id_ci
    ON students(project_id, lower(generated_student_id))
  `)
  if (duplicateGroups || reassigned) {
    console.info(JSON.stringify({
      event: 'desktop_student_id_repair',
      duplicateGroups,
      reassigned,
    }))
  }
}

/**
 * Add the capture/file model alongside the legacy photos table.
 *
 * Existing photo rows are intentionally retained. The INSERT OR IGNORE
 * statements give each of them a stable compatibility capture and JPEG file
 * record without moving bytes or changing the current gallery/upload paths.
 */
export function ensureCaptureTables(sqlite: SqliteSchemaDatabase): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cloud_id INTEGER,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      class_id INTEGER REFERENCES classes(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      is_default_class_group INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS group_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(group_id, student_id)
    );
    CREATE TABLE IF NOT EXISTS group_captures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      capture_key TEXT NOT NULL UNIQUE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      base_filename TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      pairing_status TEXT NOT NULL DEFAULT 'pending',
      rating INTEGER NOT NULL DEFAULT 0,
      review_sync_pending INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS group_capture_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      capture_id INTEGER NOT NULL REFERENCES group_captures(id) ON DELETE CASCADE,
      file_role TEXT NOT NULL,
      file_format TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      source_path TEXT,
      file_size INTEGER,
      upload_status TEXT,
      file_url TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(capture_id, file_role)
    );
    CREATE TABLE IF NOT EXISTS captures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      capture_key TEXT NOT NULL UNIQUE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
      class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL,
      group_id TEXT,
      base_filename TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      sequence INTEGER,
      favorite INTEGER NOT NULL DEFAULT 0,
      rejected INTEGER NOT NULL DEFAULT 0,
      selected INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      shoot_session_id TEXT,
      camera_serial TEXT,
      assignment_locked INTEGER NOT NULL DEFAULT 0,
      pairing_status TEXT NOT NULL DEFAULT 'pending',
      crop_x INTEGER NOT NULL DEFAULT 0,
      crop_y INTEGER NOT NULL DEFAULT 0,
      crop_scale INTEGER NOT NULL DEFAULT 100,
      aspect_ratio TEXT NOT NULL DEFAULT 'original',
      straighten_angle INTEGER NOT NULL DEFAULT 0,
      rotation INTEGER NOT NULL DEFAULT 0,
      reframe_pending INTEGER NOT NULL DEFAULT 0,
      legacy_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS image_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      capture_id INTEGER NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
      file_role TEXT NOT NULL,
      file_format TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      source_path TEXT,
      file_size INTEGER,
      checksum TEXT,
      import_time TEXT NOT NULL,
      upload_status TEXT,
      file_url TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(capture_id, file_role)
    );

    CREATE TABLE IF NOT EXISTS qr_markers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      source_path TEXT NOT NULL UNIQUE,
      captured_at TEXT NOT NULL,
      camera_id TEXT,
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS wireless_assignment_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      camera_id TEXT NOT NULL,
      photo_id INTEGER NOT NULL UNIQUE REFERENCES photos(id) ON DELETE CASCADE,
      source_path TEXT NOT NULL UNIQUE,
      file_name TEXT NOT NULL,
      captured_at_ms INTEGER,
      received_at_ms INTEGER,
      state TEXT NOT NULL CHECK (state IN ('pending', 'uncertain', 'assigned', 'manual')),
      reason TEXT NOT NULL,
      assigned_student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wireless_assignment_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      camera_id TEXT NOT NULL,
      photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
      file_name TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('hold', 'late_qr_resolution', 'manual_assignment', 'uncertain', 'qr_marker')),
      from_student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
      to_student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
      details TEXT,
      event_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wireless_student_selection_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      camera_id TEXT NOT NULL,
      student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
      mode TEXT NOT NULL CHECK (mode IN ('selection', 'qr')),
      selected_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_captures_project ON captures(project_id);
    CREATE INDEX IF NOT EXISTS idx_captures_student ON captures(student_id);
    CREATE INDEX IF NOT EXISTS idx_captures_pairing ON captures(project_id, base_filename, pairing_status);
    CREATE INDEX IF NOT EXISTS idx_image_files_capture ON image_files(capture_id);
    CREATE INDEX IF NOT EXISTS idx_image_files_checksum ON image_files(checksum);
    CREATE INDEX IF NOT EXISTS idx_image_files_source ON image_files(source_path);
    CREATE INDEX IF NOT EXISTS idx_qr_markers_student ON qr_markers(student_id, captured_at);
    CREATE INDEX IF NOT EXISTS idx_qr_markers_project ON qr_markers(project_id);
    CREATE INDEX IF NOT EXISTS idx_wireless_assignment_queue_project_state
      ON wireless_assignment_queue(project_id, state, camera_id, captured_at_ms);
    CREATE INDEX IF NOT EXISTS idx_wireless_assignment_events_project_time
      ON wireless_assignment_events(project_id, event_at);
    CREATE INDEX IF NOT EXISTS idx_wireless_student_selection_project_camera_time
      ON wireless_student_selection_events(project_id, camera_id, selected_at_ms);
    CREATE INDEX IF NOT EXISTS idx_groups_project ON groups(project_id);
    CREATE INDEX IF NOT EXISTS idx_groups_class ON groups(class_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_group_members_unique ON group_members(group_id, student_id);
    CREATE INDEX IF NOT EXISTS idx_group_members_student ON group_members(student_id);
    CREATE INDEX IF NOT EXISTS idx_group_captures_group ON group_captures(group_id);
    CREATE INDEX IF NOT EXISTS idx_group_captures_project ON group_captures(project_id);
    CREATE INDEX IF NOT EXISTS idx_group_capture_files_capture ON group_capture_files(capture_id);
  `)
  // This column was added after groups shipped; run it after CREATE TABLE so
  // fresh databases and existing installations follow the same path.
  ensureColumn(sqlite, 'groups', 'membership_dirty', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'captures', 'rating', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'captures', 'color_label', "TEXT NOT NULL DEFAULT 'none'")
  ensureColumn(sqlite, 'captures', 'review_sync_pending', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'captures', 'crop_x', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'captures', 'crop_y', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'captures', 'crop_scale', 'INTEGER NOT NULL DEFAULT 100')
  ensureColumn(sqlite, 'captures', 'aspect_ratio', "TEXT NOT NULL DEFAULT 'original'")
  ensureColumn(sqlite, 'captures', 'straighten_angle', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'captures', 'rotation', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'captures', 'reframe_pending', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'wireless_assignment_queue', 'received_at_ms', 'INTEGER')
  sqlite.exec(`
    UPDATE wireless_assignment_queue
    SET received_at_ms = CAST(strftime('%s', created_at) AS INTEGER) * 1000
    WHERE received_at_ms IS NULL
  `)
  ensureColumn(sqlite, 'qr_markers', 'camera_id', 'TEXT')
  ensureColumn(sqlite, 'qr_markers', 'received_at', 'TEXT')
  sqlite.exec('UPDATE qr_markers SET received_at = created_at WHERE received_at IS NULL')
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_qr_markers_camera_time
    ON qr_markers(project_id, camera_id, captured_at)
  `)
  ensureColumn(sqlite, 'group_capture_files', 'gallery_ready', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'group_captures', 'rating', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(sqlite, 'group_captures', 'review_sync_pending', 'INTEGER NOT NULL DEFAULT 0')

  // Early student captures were given the portrait guide as their stored
  // aspect ratio even though no framing edit had been made. Restore those
  // captures to their source orientation; explicit edits remain untouched.
  sqlite.exec(`
    UPDATE captures
    SET aspect_ratio = 'original'
    WHERE group_id IS NULL
      AND aspect_ratio = '5:7'
      AND crop_x = 0
      AND crop_y = 0
      AND crop_scale = 100
      AND straighten_angle = 0
      AND rotation = 0
      AND reframe_pending = 0
  `)

  sqlite.exec(`
    -- If a newer capture row already represents this shutter event, attach the
    -- legacy photo to it instead of creating a second gallery capture.
    UPDATE captures
    SET legacy_photo_id = (
      SELECT p.id
      FROM photos p
      WHERE p.project_id = captures.project_id
        AND p.student_id = captures.student_id
        AND p.captured_at = captures.captured_at
        AND (
          CASE
            WHEN instr(p.file_name, '.') > 0
            THEN substr(p.file_name, 1, instr(p.file_name, '.') - 1)
            ELSE p.file_name
          END
        ) = captures.base_filename
        AND NOT EXISTS (
          SELECT 1 FROM captures linked
          WHERE linked.legacy_photo_id = p.id
        )
      LIMIT 1
    )
    WHERE captures.legacy_photo_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM photos p
        WHERE p.project_id = captures.project_id
          AND p.student_id = captures.student_id
          AND p.captured_at = captures.captured_at
          AND (
            CASE
              WHEN instr(p.file_name, '.') > 0
              THEN substr(p.file_name, 1, instr(p.file_name, '.') - 1)
              ELSE p.file_name
            END
          ) = captures.base_filename
      );

    INSERT OR IGNORE INTO captures (
      capture_key, project_id, student_id, class_id, base_filename, captured_at,
      assignment_locked, pairing_status, legacy_photo_id, created_at, updated_at
    )
    SELECT
      'legacy-photo:' || p.id,
      p.project_id,
      p.student_id,
      (SELECT s.class_id FROM students s WHERE s.id = p.student_id),
      CASE
        WHEN instr(p.file_name, '.') > 0
        THEN substr(p.file_name, 1, instr(p.file_name, '.') - 1)
        ELSE p.file_name
      END,
      p.captured_at,
      1,
      CASE
        WHEN p.is_matched = 1 THEN 'jpeg_only'
        ELSE 'unpaired'
      END,
      p.id,
      p.created_at,
      p.created_at
    FROM photos p
    WHERE NOT EXISTS (
      SELECT 1
      FROM captures c
      WHERE c.legacy_photo_id = p.id
         OR (
           c.project_id = p.project_id
           AND c.student_id = p.student_id
           AND c.captured_at = p.captured_at
           AND c.base_filename = CASE
             WHEN instr(p.file_name, '.') > 0
             THEN substr(p.file_name, 1, instr(p.file_name, '.') - 1)
             ELSE p.file_name
           END
         )
    );

    INSERT OR IGNORE INTO image_files (
      capture_id, file_role, file_format, original_filename, stored_path,
      source_path, import_time, upload_status, file_url, created_at
    )
    SELECT
      c.id,
      'JPEG',
      CASE
        WHEN lower(p.file_name) LIKE '%.jpeg' THEN 'JPEG'
        ELSE 'JPG'
      END,
      p.file_name,
      p.file_path,
      p.file_path,
      p.created_at,
      p.upload_status,
      p.file_url,
      p.created_at
    FROM photos p
    JOIN captures c ON c.legacy_photo_id = p.id
    WHERE NOT EXISTS (
      SELECT 1 FROM image_files f
      WHERE f.capture_id = c.id AND f.file_role = 'JPEG'
    );

    UPDATE captures
    SET pairing_status = CASE
      WHEN EXISTS (
        SELECT 1 FROM image_files f
        WHERE f.capture_id = captures.id AND f.file_role = 'JPEG'
      ) AND EXISTS (
        SELECT 1 FROM image_files f
        WHERE f.capture_id = captures.id AND f.file_role = 'RAW'
      ) THEN 'complete'
      WHEN EXISTS (
        SELECT 1 FROM image_files f
        WHERE f.capture_id = captures.id AND f.file_role = 'JPEG'
      ) THEN 'jpeg_only'
      WHEN EXISTS (
        SELECT 1 FROM image_files f
        WHERE f.capture_id = captures.id AND f.file_role = 'RAW'
      ) THEN 'raw_only'
      ELSE 'unpaired'
    END
    WHERE legacy_photo_id IS NOT NULL;
  `)

  // Legacy finished projects predate durable progress counters. Reconstruct
  // their completed file total from the compatibility capture/file tables so
  // their synced state remains useful after an upgrade or restart.
  sqlite.exec(`
    UPDATE projects
    SET
      sync_total_files = (
        SELECT COUNT(*) FROM image_files f
        JOIN captures c ON c.id = f.capture_id
        WHERE c.project_id = projects.id AND c.student_id IS NOT NULL
      ) + (
        SELECT COUNT(*) FROM group_capture_files gf
        JOIN group_captures gc ON gc.id = gf.capture_id
        WHERE gc.project_id = projects.id
      ),
      sync_completed_files = (
        SELECT COUNT(*) FROM image_files f
        JOIN captures c ON c.id = f.capture_id
        WHERE c.project_id = projects.id AND c.student_id IS NOT NULL
      ) + (
        SELECT COUNT(*) FROM group_capture_files gf
        JOIN group_captures gc ON gc.id = gf.capture_id
        WHERE gc.project_id = projects.id
      )
    WHERE sync_status = 'synced' AND sync_total_files = 0
  `)

  // Legacy finished projects predate durable progress counters. Reconstruct
  // their completed file total from the compatibility capture/file tables so
  // their synced state remains useful after an upgrade or restart.
  sqlite.exec(`
    UPDATE projects
    SET
      sync_total_files = (
        SELECT COUNT(*) FROM image_files f
        JOIN captures c ON c.id = f.capture_id
        WHERE c.project_id = projects.id AND c.student_id IS NOT NULL
      ) + (
        SELECT COUNT(*) FROM group_capture_files gf
        JOIN group_captures gc ON gc.id = gf.capture_id
        WHERE gc.project_id = projects.id
      ),
      sync_completed_files = (
        SELECT COUNT(*) FROM image_files f
        JOIN captures c ON c.id = f.capture_id
        WHERE c.project_id = projects.id AND c.student_id IS NOT NULL
      ) + (
        SELECT COUNT(*) FROM group_capture_files gf
        JOIN group_captures gc ON gc.id = gf.capture_id
        WHERE gc.project_id = projects.id
      )
    WHERE sync_status = 'synced' AND sync_total_files = 0
  `)
}

export function ensureBatchQrImportTables(sqlite: SqliteSchemaDatabase): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS batch_qr_import_batches (
      id TEXT PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      source_label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'scanning',
      total_files INTEGER NOT NULL DEFAULT 0,
      processed_files INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS batch_qr_import_batches_project_updated
      ON batch_qr_import_batches(project_id, updated_at);

    CREATE TABLE IF NOT EXISTS batch_qr_import_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL REFERENCES batch_qr_import_batches(id) ON DELETE CASCADE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      sequence_id TEXT,
      file_order INTEGER NOT NULL,
      source_path TEXT NOT NULL,
      staged_path TEXT NOT NULL,
      thumbnail_path TEXT,
      archive_path TEXT,
      file_name TEXT NOT NULL,
      file_role TEXT NOT NULL,
      captured_at TEXT,
      time_source TEXT NOT NULL,
      camera_label TEXT,
      content_hash TEXT NOT NULL,
      qr_status TEXT NOT NULL DEFAULT 'none',
      qr_payload TEXT,
      qr_project_name TEXT,
      qr_class_name TEXT,
      detected_student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
      student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'needs_review',
      reason TEXT,
      portrait_confirmed INTEGER NOT NULL DEFAULT 0,
      is_qr_slate INTEGER NOT NULL DEFAULT 0,
      manual_override INTEGER NOT NULL DEFAULT 0,
      imported_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
      imported_capture_id INTEGER REFERENCES captures(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(batch_id, source_path)
    );

    CREATE INDEX IF NOT EXISTS batch_qr_import_items_batch_order
      ON batch_qr_import_items(batch_id, file_order);
    CREATE INDEX IF NOT EXISTS batch_qr_import_items_project_hash
      ON batch_qr_import_items(project_id, content_hash);

    CREATE TABLE IF NOT EXISTS batch_qr_import_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL REFERENCES batch_qr_import_batches(id) ON DELETE CASCADE,
      item_id INTEGER REFERENCES batch_qr_import_items(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL,
      source_file_name TEXT,
      previous_student_id INTEGER,
      new_student_id INTEGER,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS batch_qr_import_events_batch_time
      ON batch_qr_import_events(batch_id, created_at);
  `)
  ensureColumn(sqlite, 'batch_qr_import_items', 'portrait_confirmed', 'INTEGER NOT NULL DEFAULT 0')
  sqlite.exec(`
    UPDATE batch_qr_import_items
    SET status = 'needs_review',
        reason = COALESCE(NULLIF(reason, ''), 'Confirm this is an individual portrait or mark it as a group photo.'),
        updated_at = datetime('now')
    WHERE status = 'ready'
      AND portrait_confirmed = 0
      AND is_qr_slate = 0;
  `)
}
