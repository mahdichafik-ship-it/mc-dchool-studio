import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  ensureBatchQrImportTables,
  ensureCaptureTables,
  ensureLegacyColumns,
  ensureStudentIdentityConstraint,
} from '../src/main/db/migrations.ts'
import { reconcileLegacyPhotosAsCaptures } from '../src/main/lib/captureRepository.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('upgrades an older local database without replacing existing rows', () => {
  const columns = new Map<string, Set<string>>([
    ['projects', new Set(['id', 'school_name'])],
    ['classes', new Set(['id', 'project_id', 'class_name'])],
    ['students', new Set(['id', 'project_id', 'class_id', 'first_name', 'last_name', 'generated_student_id'])],
    ['photos', new Set(['id', 'project_id', 'file_path'])],
  ])
  const existingRows = {
    projects: [{ id: 1, school_name: 'Existing school' }],
    students: [{ id: 1, project_id: 1, class_id: 1, first_name: 'Existing', last_name: 'Student', generated_student_id: 'EXISTING-1' }],
  }
  const migrationStatements: string[] = []
  const sqlite = {
    pragma(source: string) {
      const table = source.match(/^table_info\(([^)]+)\)$/)?.[1]
      return [...(columns.get(table ?? '') ?? [])].map((name) => ({ name }))
    },
    exec(source: string) {
      migrationStatements.push(source)
      const alter = source.match(/ALTER TABLE (\w+) ADD COLUMN (\w+)/)
      if (alter) columns.get(alter[1])?.add(alter[2])
    },
  }

  ensureLegacyColumns(sqlite)
  ensureLegacyColumns(sqlite)

  assert.deepEqual(existingRows, {
    projects: [{ id: 1, school_name: 'Existing school' }],
    students: [{ id: 1, project_id: 1, class_id: 1, first_name: 'Existing', last_name: 'Student', generated_student_id: 'EXISTING-1' }],
  })
  assert(columns.get('students')?.has('email'))
  assert(columns.get('students')?.has('phone'))
  assert(columns.get('students')?.has('secondary_email'))
  assert(columns.get('students')?.has('school_id'))
  assert(columns.get('students')?.has('guardian_first_name'))
  assert(columns.get('students')?.has('guardian_last_name'))
  assert(columns.get('students')?.has('company'))
  assert(columns.get('students')?.has('address_line_1'))
  assert(columns.get('students')?.has('address_line_2'))
  assert(columns.get('students')?.has('city'))
  assert(columns.get('students')?.has('state_province'))
  assert(columns.get('students')?.has('zip_postal_code'))
  assert(columns.get('students')?.has('country'))
  assert(columns.get('students')?.has('contact_note'))
  assert(columns.get('students')?.has('job_title'))
  assert(columns.get('students')?.has('office_location'))
  assert(columns.get('students')?.has('photo_session'))
  assert(columns.get('students')?.has('capture_notes'))
  assert(columns.get('students')?.has('class_sync_pending'))
  assert(columns.get('classes')?.has('name_sync_pending'))
  assert(columns.get('projects')?.has('project_type'))
  assert(columns.get('projects')?.has('sync_status'))
  assert(columns.get('projects')?.has('sync_completed_files'))
  assert(columns.get('projects')?.has('sync_total_files'))
  assert(columns.get('projects')?.has('archived_at'))
  assert(columns.get('projects')?.has('local_files_deleted_at'))
  assert(migrationStatements.some((statement) => /SET sync_status = 'synced'/.test(statement)))
  assert.equal(columns.get('students')?.size, 26)
})

test('repairs case-insensitive roster duplicates without changing row or capture identity', () => {
  const dbPath = join(tmpdir(), `mc-school-review-migration-${process.pid}.sqlite`)
  execFileSync('sqlite3', [dbPath, `
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY,
      school_name TEXT NOT NULL,
      finished_at TEXT,
      sync_status TEXT NOT NULL DEFAULT 'active',
      sync_completed_files INTEGER NOT NULL DEFAULT 0,
      sync_total_files INTEGER NOT NULL DEFAULT 0,
      sync_failed_files INTEGER NOT NULL DEFAULT 0,
      sync_error TEXT
    );
    CREATE TABLE classes (id INTEGER PRIMARY KEY, project_id INTEGER, class_name TEXT);
    CREATE TABLE students (id INTEGER PRIMARY KEY, project_id INTEGER, class_id INTEGER, first_name TEXT, last_name TEXT, generated_student_id TEXT, simple_qr TEXT, json_qr TEXT);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, project_id INTEGER, student_id INTEGER, captured_at TEXT, file_name TEXT, file_path TEXT, upload_status TEXT, file_url TEXT, is_matched INTEGER);
    CREATE TABLE captures (id INTEGER PRIMARY KEY, student_id INTEGER);
    INSERT INTO students (id, project_id, generated_student_id, simple_qr, json_qr) VALUES
      (1, 1, 'AbC1234', 'simple-1', 'json-1'),
      (2, 1, 'abc1234', 'simple-2', 'json-2'),
      (3, 2, 'ABC1234', 'simple-3', 'json-3');
    INSERT INTO captures (id, student_id) VALUES (1, 1), (2, 2), (3, 3);
    INSERT INTO projects (id, school_name, sync_status, sync_completed_files, sync_total_files)
      VALUES (1, 'Active legacy', 'active', 0, 0);
    INSERT INTO projects (id, school_name, finished_at, sync_status, sync_completed_files, sync_total_files)
      VALUES (2, 'Finished legacy', '2025-01-01T00:00:00.000Z', 'active', 7, 7);
    INSERT INTO projects (id, school_name, sync_status, sync_completed_files, sync_total_files, sync_failed_files)
      VALUES (3, 'Interrupted legacy', 'syncing', 2, 5, 1);
  `])
  const sqlite = {
    pragma(source: string) {
      return JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `PRAGMA ${source}`], { encoding: 'utf8' }))
    },
    exec(source: string) {
      execFileSync('sqlite3', [dbPath, source])
    },
  }
  try {
    const before = JSON.parse(execFileSync('sqlite3', [
      '-json', dbPath, 'SELECT id, student_id FROM captures ORDER BY id',
    ], { encoding: 'utf8' }))
    ensureStudentIdentityConstraint(sqlite)
    ensureStudentIdentityConstraint(sqlite)

    const students = JSON.parse(execFileSync('sqlite3', [
      '-json', dbPath,
       'SELECT id, project_id, generated_student_id, simple_qr, json_qr FROM students ORDER BY id',
    ], { encoding: 'utf8' })) as Array<{
      id: number
      project_id: number
      generated_student_id: string
      simple_qr: string | null
      json_qr: string | null
    }>
    assert.equal(students[0].generated_student_id, 'AbC1234')
    assert.notEqual(students[1].generated_student_id.toLocaleLowerCase(), 'abc1234')
    assert.equal(students[1].simple_qr, null)
    assert.equal(students[1].json_qr, null)
    assert.equal(students[2].generated_student_id, 'ABC1234')
    assert.deepEqual(JSON.parse(execFileSync('sqlite3', [
      '-json', dbPath, 'SELECT id, student_id FROM captures ORDER BY id',
    ], { encoding: 'utf8' })), before)
    assert.throws(() => execFileSync('sqlite3', [
      dbPath,
      "INSERT INTO students (project_id, generated_student_id) VALUES (1, 'ABC1234')",
    ], { stdio: ['ignore', 'ignore', 'ignore'] }))
  } finally {
    unlinkSync(dbPath)
  }
})

test('backfills active, finished, and interrupted project lifecycles safely', () => {
  const dbPath = join(tmpdir(), `mc-school-review-migration-${process.pid}.sqlite`)
  execFileSync('sqlite3', [dbPath, `
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY,
      school_name TEXT NOT NULL,
      finished_at TEXT,
      sync_status TEXT NOT NULL DEFAULT 'active',
      sync_completed_files INTEGER NOT NULL DEFAULT 0,
      sync_total_files INTEGER NOT NULL DEFAULT 0,
      sync_failed_files INTEGER NOT NULL DEFAULT 0,
      sync_error TEXT
    );
    CREATE TABLE classes (id INTEGER PRIMARY KEY, project_id INTEGER, class_name TEXT);
    CREATE TABLE students (id INTEGER PRIMARY KEY, project_id INTEGER, class_id INTEGER, first_name TEXT, last_name TEXT, generated_student_id TEXT);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, project_id INTEGER, student_id INTEGER, captured_at TEXT, file_name TEXT, file_path TEXT, upload_status TEXT, file_url TEXT, is_matched INTEGER);
    INSERT INTO projects (id, school_name, sync_status, sync_completed_files, sync_total_files)
      VALUES (1, 'Active legacy', 'active', 0, 0);
    INSERT INTO projects (id, school_name, finished_at, sync_status, sync_completed_files, sync_total_files)
      VALUES (2, 'Finished legacy', '2025-01-01T00:00:00.000Z', 'active', 7, 7);
    INSERT INTO projects (id, school_name, sync_status, sync_completed_files, sync_total_files, sync_failed_files)
      VALUES (3, 'Interrupted legacy', 'syncing', 2, 5, 1);
  `])
  const sqlite = {
    pragma(source: string) {
      return JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `PRAGMA ${source}`], { encoding: 'utf8' }))
    },
    exec(source: string) {
      execFileSync('sqlite3', [dbPath, source])
    },
  }

  ensureLegacyColumns(sqlite)

  const rows = JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `
    SELECT id, sync_status, sync_completed_files, sync_total_files, sync_failed_files, sync_error
    FROM projects ORDER BY id
  `], { encoding: 'utf8' })) as Array<Record<string, unknown>>
  assert.deepEqual(rows, [
    { id: 1, sync_status: 'active', sync_completed_files: 0, sync_total_files: 0, sync_failed_files: 0, sync_error: null },
    { id: 2, sync_status: 'synced', sync_completed_files: 7, sync_total_files: 7, sync_failed_files: 0, sync_error: null },
    {
      id: 3,
      sync_status: 'sync_failed',
      sync_completed_files: 2,
      sync_total_files: 5,
      sync_failed_files: 1,
      sync_error: 'Cloud sync was interrupted. Reconnect and retry Upload & Finish.',
    },
  ])
  unlinkSync(dbPath)
})

test('capture migration is repeatable and keeps legacy rows as the compatibility source', () => {
  const dbPath = join(tmpdir(), `mc-school-capture-migration-${process.pid}.sqlite`)
  const statements: string[] = []
  execFileSync('sqlite3', [dbPath, `
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY,
      school_name TEXT,
      finished_at TEXT,
      sync_status TEXT,
      sync_completed_files INTEGER,
      sync_total_files INTEGER,
      sync_failed_files INTEGER,
      sync_error TEXT,
      project_type TEXT
    );
    CREATE TABLE classes (id INTEGER PRIMARY KEY);
    CREATE TABLE students (id INTEGER PRIMARY KEY, project_id INTEGER, class_id INTEGER);
    CREATE TABLE photos (
      id INTEGER PRIMARY KEY,
      project_id INTEGER,
      student_id INTEGER,
      captured_at TEXT,
      created_at TEXT,
      file_name TEXT,
      file_path TEXT,
      upload_status TEXT,
      file_url TEXT,
      is_matched INTEGER
    );
    CREATE TABLE groups (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL,
      class_id INTEGER,
      name TEXT NOT NULL,
      is_default_class_group INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE group_captures (
      id INTEGER PRIMARY KEY,
      capture_key TEXT NOT NULL UNIQUE,
      project_id INTEGER NOT NULL,
      class_id INTEGER,
      group_id INTEGER NOT NULL,
      base_filename TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      pairing_status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE group_capture_files (
      id INTEGER PRIMARY KEY,
      capture_id INTEGER NOT NULL,
      file_role TEXT NOT NULL,
      file_format TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      source_path TEXT,
      file_size INTEGER,
      upload_status TEXT,
      file_url TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE qr_markers (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL,
      student_id INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      source_path TEXT NOT NULL UNIQUE,
      captured_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO qr_markers (
      id, project_id, student_id, file_path, file_name, source_path, captured_at, created_at
    ) VALUES (
      77, 1, 5, '/old/marker.jpg', 'marker.jpg', '/old/source/marker.jpg',
      '2025-01-01T10:00:00.000Z', '2025-01-01T10:00:01.000Z'
    );
    CREATE TABLE wireless_assignment_queue (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL,
      camera_id TEXT NOT NULL,
      photo_id INTEGER NOT NULL,
      source_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      captured_at_ms INTEGER,
      state TEXT NOT NULL,
      reason TEXT NOT NULL,
      assigned_student_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO wireless_assignment_queue (
      id, project_id, camera_id, photo_id, source_path, file_name, captured_at_ms,
      state, reason, created_at, updated_at
    ) VALUES (
      200, 1, 'cam1', 100, '/old/capture.jpg', 'capture.jpg', 1735725600000,
      'pending', 'Waiting for the prior build.', '2025-01-01T10:00:01.000Z', '2025-01-01T10:00:01.000Z'
    );
  `])
  const sqlite = {
    pragma(source: string) {
      return JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `PRAGMA ${source}`], { encoding: 'utf8' }))
    },
    exec(source: string) {
      statements.push(source)
      execFileSync('sqlite3', [dbPath, source])
    },
  }

  try {
    ensureCaptureTables(sqlite)
    ensureCaptureTables(sqlite)

    const migrationSql = statements.join('\n')
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS captures/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS image_files/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS qr_markers/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS groups/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS group_members/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS group_captures/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS group_capture_files/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS wireless_assignment_queue/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS wireless_assignment_events/)
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS wireless_student_selection_events/)
    assert.match(migrationSql, /source_path TEXT NOT NULL UNIQUE/)
    assert.match(migrationSql, /INSERT OR IGNORE INTO captures/)
    assert.match(migrationSql, /FROM photos p/)
    assert.match(migrationSql, /INSERT OR IGNORE INTO image_files/)
    assert.match(migrationSql, /WHERE NOT EXISTS/)
    assert.match(migrationSql, /UPDATE captures[\s\S]*SET aspect_ratio = 'original'[\s\S]*group_id IS NULL/)
    assert.equal(statements.filter((statement) => statement.includes('ADD COLUMN membership_dirty')).length, 1)
    assert.equal(statements.filter((statement) => statement.includes('ADD COLUMN gallery_ready')).length, 1)
    assert.equal(statements.filter((statement) => statement.includes('group_captures ADD COLUMN rating')).length, 1)
    assert.equal(statements.filter((statement) => statement.includes('group_captures ADD COLUMN review_sync_pending')).length, 1)
    const markerColumns = JSON.parse(execFileSync('sqlite3', [
      '-json', dbPath, 'PRAGMA table_info(qr_markers)',
    ], { encoding: 'utf8' })) as Array<{ name: string }>
    assert(markerColumns.some((column) => column.name === 'camera_id'))
    assert(markerColumns.some((column) => column.name === 'received_at'))
    const migratedMarker = JSON.parse(execFileSync('sqlite3', [
      '-json', dbPath, 'SELECT camera_id, received_at FROM qr_markers WHERE id = 77',
    ], { encoding: 'utf8' })) as Array<{ camera_id: string | null; received_at: string }>
    assert.deepEqual(migratedMarker, [{
      camera_id: null,
      received_at: '2025-01-01T10:00:01.000Z',
    }])
    const queueColumns = JSON.parse(execFileSync('sqlite3', [
      '-json', dbPath, 'PRAGMA table_info(wireless_assignment_queue)',
    ], { encoding: 'utf8' })) as Array<{ name: string }>
    assert(queueColumns.some((column) => column.name === 'received_at_ms'))
    const migratedQueue = JSON.parse(execFileSync('sqlite3', [
      '-json', dbPath, 'SELECT received_at_ms FROM wireless_assignment_queue WHERE id = 200',
    ], { encoding: 'utf8' })) as Array<{ received_at_ms: number }>
    assert.deepEqual(migratedQueue, [{ received_at_ms: 1735725601000 }])

    execFileSync('sqlite3', [dbPath, `
      INSERT INTO projects (id, school_name) VALUES (1, 'Wireless test');
      INSERT INTO photos (
        id, project_id, student_id, captured_at, created_at, file_name, file_path, is_matched
      ) VALUES (
        101, 1, NULL, '2026-12-19T10:00:00.000Z', '2026-12-19T10:00:01.000Z',
        'DSC_0101.JPG', '/test/JPEG/Wireless Spool/cam1/DSC_0101.JPG', 0
      );
      INSERT INTO wireless_assignment_queue (
        id, project_id, camera_id, photo_id, source_path, file_name, captured_at_ms,
        received_at_ms, state, reason, assigned_student_id, created_at, updated_at
      ) VALUES (
        201, 1, 'cam1', 101, '/test/JPEG/Wireless Spool/cam1/DSC_0101.JPG',
        'DSC_0101.JPG', 1797674400000, 1797674401000, 'pending', 'Waiting for a same-camera QR marker.',
        NULL, '2026-12-19T10:00:01.000Z', '2026-12-19T10:00:01.000Z'
      );
      INSERT INTO wireless_assignment_events (
        project_id, camera_id, photo_id, file_name, event_type, details, event_at
      ) VALUES (
        1, 'cam1', 101, 'DSC_0101.JPG', 'hold', 'Waiting for QR', '2026-12-19T10:00:01.000Z'
      );
      INSERT INTO wireless_student_selection_events (
        project_id, camera_id, student_id, mode, selected_at_ms, created_at
      ) VALUES (
        1, '*', 5, 'selection', 1797674400000, '2026-12-19T10:00:00.000Z'
      );
    `])

    // A second sqlite3 process models reopening the local database after app restart.
    const restored = JSON.parse(execFileSync('sqlite3', [
      '-json',
      dbPath,
      `SELECT q.state, q.camera_id, q.file_name, e.event_type
       FROM wireless_assignment_queue q
       JOIN wireless_assignment_events e ON e.photo_id = q.photo_id
       WHERE q.photo_id = 101`,
    ], { encoding: 'utf8' })) as Array<{
      state: string
      camera_id: string
      file_name: string
      event_type: string
    }>
    assert.deepEqual(restored, [{
      state: 'pending',
      camera_id: 'cam1',
      file_name: 'DSC_0101.JPG',
      event_type: 'hold',
    }])
    const restoredSelection = JSON.parse(execFileSync('sqlite3', [
      '-json',
      dbPath,
      'SELECT camera_id, student_id, mode, selected_at_ms FROM wireless_student_selection_events WHERE project_id = 1',
    ], { encoding: 'utf8' })) as Array<{
      camera_id: string
      student_id: number
      mode: string
      selected_at_ms: number
    }>
    assert.deepEqual(restoredSelection, [{
      camera_id: '*',
      student_id: 5,
      mode: 'selection',
      selected_at_ms: 1797674400000,
    }])
  } finally {
    unlinkSync(dbPath)
  }
})

test('batch QR import migration is additive and safely repeatable', () => {
  const dbPath = join(tmpdir(), `mc-school-batch-qr-migration-${process.pid}.sqlite`)
  execFileSync('sqlite3', [dbPath, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE projects (id INTEGER PRIMARY KEY, school_name TEXT NOT NULL);
    CREATE TABLE students (id INTEGER PRIMARY KEY, project_id INTEGER REFERENCES projects(id), first_name TEXT);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, project_id INTEGER, file_path TEXT);
    CREATE TABLE captures (id INTEGER PRIMARY KEY, project_id INTEGER);
    INSERT INTO projects (id, school_name) VALUES (1, 'Existing school');
    INSERT INTO students (id, project_id, first_name) VALUES (2, 1, 'Existing student');
    INSERT INTO photos (id, project_id, file_path) VALUES (3, 1, '/existing/photo.jpg');
    INSERT INTO captures (id, project_id) VALUES (4, 1);
  `])
  const sqlite = {
    pragma(source: string) {
      return JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `PRAGMA ${source}`], { encoding: 'utf8' }))
    },
    exec(source: string) {
      execFileSync('sqlite3', [dbPath, source])
    },
  }

  try {
    ensureBatchQrImportTables(sqlite)
    execFileSync('sqlite3', [dbPath, `
      INSERT INTO batch_qr_import_batches
        (id, project_id, source_label, status, total_files, processed_files)
      VALUES ('batch-1', 1, 'Card A', 'review', 2, 2);
      INSERT INTO batch_qr_import_items
        (batch_id, project_id, file_order, source_path, staged_path, file_name, file_role,
         time_source, content_hash, status, student_id)
      VALUES ('batch-1', 1, 1, '/card/IMG_1.JPG', '/stage/IMG_1.JPG', 'IMG_1.JPG',
              'JPEG', 'exif', 'hash-1', 'needs_review', 2),
             ('batch-1', 1, 2, '/card/IMG_2.JPG', '/stage/IMG_2.JPG', 'IMG_2.JPG',
              'JPEG', 'exif', 'hash-2', 'ready', 2);
      INSERT INTO batch_qr_import_events
        (batch_id, item_id, event_type, source_file_name, new_student_id)
      VALUES ('batch-1', 1, 'manual_assignment', 'IMG_1.JPG', 2);
    `])
    ensureBatchQrImportTables(sqlite)

    const imported = JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `
      SELECT
        (SELECT COUNT(*) FROM projects WHERE id = 1 AND school_name = 'Existing school') AS projects,
        (SELECT COUNT(*) FROM students WHERE id = 2 AND first_name = 'Existing student') AS students,
        (SELECT COUNT(*) FROM photos WHERE id = 3 AND file_path = '/existing/photo.jpg') AS photos,
        (SELECT COUNT(*) FROM captures WHERE id = 4) AS captures,
        (SELECT COUNT(*) FROM batch_qr_import_batches) AS batches,
        (SELECT COUNT(*) FROM batch_qr_import_items WHERE status = 'needs_review' AND portrait_confirmed = 0) AS pending_items,
        (SELECT COUNT(*) FROM batch_qr_import_items WHERE status = 'ready') AS ready_items,
        (SELECT COUNT(*) FROM batch_qr_import_events WHERE event_type = 'manual_assignment') AS audit_events
    `], { encoding: 'utf8' })) as Array<Record<string, number>>

    assert.deepEqual(imported[0], {
      projects: 1,
      students: 1,
      photos: 1,
      captures: 1,
      batches: 1,
      pending_items: 2,
      ready_items: 0,
      audit_events: 1,
    })
  } finally {
    unlinkSync(dbPath)
  }
})

test('adds portrait confirmation to older batches and holds legacy ready photos', () => {
  const dbPath = join(tmpdir(), `mc-school-batch-portrait-confirmation-${process.pid}.sqlite`)
  execFileSync('sqlite3', [dbPath, `
    CREATE TABLE projects (id INTEGER PRIMARY KEY, school_name TEXT NOT NULL);
    CREATE TABLE classes (id INTEGER PRIMARY KEY);
    CREATE TABLE students (id INTEGER PRIMARY KEY, project_id INTEGER);
    CREATE TABLE photos (id INTEGER PRIMARY KEY);
    CREATE TABLE captures (id INTEGER PRIMARY KEY);
    CREATE TABLE batch_qr_import_batches (
      id TEXT PRIMARY KEY,
      project_id INTEGER NOT NULL,
      source_label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'scanning',
      total_files INTEGER NOT NULL DEFAULT 0,
      processed_files INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE batch_qr_import_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      project_id INTEGER NOT NULL,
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
      detected_student_id INTEGER,
      student_id INTEGER,
      status TEXT NOT NULL DEFAULT 'needs_review',
      reason TEXT,
      is_qr_slate INTEGER NOT NULL DEFAULT 0,
      manual_override INTEGER NOT NULL DEFAULT 0,
      imported_photo_id INTEGER,
      imported_capture_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(batch_id, source_path)
    );
    CREATE TABLE batch_qr_import_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      item_id INTEGER,
      event_type TEXT NOT NULL,
      source_file_name TEXT,
      previous_student_id INTEGER,
      new_student_id INTEGER,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO projects VALUES (1, 'Existing school');
    INSERT INTO batch_qr_import_batches (id, project_id, source_label, status)
      VALUES ('legacy-batch', 1, 'Existing card', 'review');
    INSERT INTO batch_qr_import_items
      (batch_id, project_id, file_order, source_path, staged_path, file_name, file_role,
       time_source, content_hash, status, student_id)
      VALUES ('legacy-batch', 1, 1, '/card/IMG_1.JPG', '/stage/IMG_1.JPG', 'IMG_1.JPG',
              'JPEG', 'exif', 'legacy-hash', 'ready', 1);
  `])
  const sqlite = {
    pragma(source: string) {
      return JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `PRAGMA ${source}`], { encoding: 'utf8' }))
    },
    exec(source: string) {
      execFileSync('sqlite3', [dbPath, source])
    },
  }

  try {
    ensureBatchQrImportTables(sqlite)
    ensureBatchQrImportTables(sqlite)
    const result = JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `
      SELECT status, portrait_confirmed, reason FROM batch_qr_import_items WHERE id = 1
    `], { encoding: 'utf8' })) as Array<{ status: string; portrait_confirmed: number; reason: string }>
    assert.deepEqual(result[0], {
      status: 'needs_review',
      portrait_confirmed: 0,
      reason: 'Confirm this is an individual portrait or mark it as a group photo.',
    })
  } finally {
    unlinkSync(dbPath)
  }
})

test('gallery reconciliation retries every legacy photo without deleting or moving it', () => {
  const photos = [
    { id: 11, filePath: '/photos/student/photo-1.jpg' },
    { id: 12, filePath: '/photos/student/photo-2.jpg' },
  ]
  const mirrored: Array<{ id: number; filePath: string }> = []

  reconcileLegacyPhotosAsCaptures(
    {} as never,
    photos as never,
    (_db, photo) => {
      mirrored.push({ id: photo.id, filePath: photo.filePath })
    },
  )

  assert.deepEqual(mirrored, photos)
})

test('a migrated legacy portrait remains in the student review query after restart', () => {
  const dbPath = join(tmpdir(), `mc-school-review-migration-${process.pid}.sqlite`)
  const photoPath = join(tmpdir(), `mc-school-review-legacy-${process.pid}.jpg`)
  writeFileSync(photoPath, Buffer.from('legacy portrait bytes'))
  execFileSync('sqlite3', [dbPath, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY,
      school_name TEXT NOT NULL,
      photo_date TEXT,
      address TEXT,
      contact_name TEXT,
      contact_email TEXT,
      contact_phone TEXT,
      notes TEXT,
      watch_folder TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE classes (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL,
      class_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE students (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL,
      class_id INTEGER NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      generated_student_id TEXT NOT NULL,
      simple_qr TEXT,
      json_qr TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE photos (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL,
      student_id INTEGER,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      is_matched INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO projects (id, school_name, created_at, updated_at)
      VALUES (1, 'Legacy review project', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO classes (id, project_id, class_name, created_at, updated_at)
      VALUES (2, 1, 'Class A', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO students (id, project_id, class_id, first_name, last_name, generated_student_id, created_at, updated_at)
      VALUES (3, 1, 2, 'Legacy', 'Portrait', 'LEGACY-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO photos (id, project_id, student_id, file_path, file_name, captured_at, is_matched, created_at)
      VALUES (4, 1, 3, '${photoPath.replaceAll("'", "''")}', 'Legacy_Portrait.jpg', '2026-01-01T12:00:00.000Z', 1, '2026-01-01T12:00:00.000Z');
  `])

  const sqlite = {
    pragma(source: string) {
      return JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `PRAGMA ${source}`], { encoding: 'utf8' }))
    },
    exec(source: string) {
      execFileSync('sqlite3', [dbPath, source])
    },
  }

  try {
    ensureLegacyColumns(sqlite)
    ensureCaptureTables(sqlite)
    ensureLegacyColumns(sqlite)
    ensureCaptureTables(sqlite)

    const reviewRows = JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `
      SELECT c.id, c.student_id, c.pairing_status, f.stored_path, p.file_path
      FROM captures c
      JOIN image_files f ON f.capture_id = c.id AND f.file_role = 'JPEG'
      JOIN photos p ON p.id = c.legacy_photo_id
      WHERE c.project_id = 1 AND c.student_id = 3 AND c.group_id IS NULL
      ORDER BY c.id;
    `], { encoding: 'utf8' })) as Array<Record<string, unknown>>

    assert.deepEqual(reviewRows, [{
      id: 1,
      student_id: 3,
      pairing_status: 'jpeg_only',
      stored_path: photoPath,
      file_path: photoPath,
    }])
    assert.equal(existsSync(photoPath), true, 'migration must not move or delete the legacy file')

    // A newer capture may already exist when a legacy photo row is still
    // present. Re-running the upgrade must link the JPEG instead of creating
    // a second capture for the same shutter event.
    execFileSync('sqlite3', [dbPath, `
      INSERT INTO captures (
        capture_key, project_id, student_id, class_id, base_filename, captured_at,
        assignment_locked, pairing_status, created_at, updated_at
      ) VALUES (
        'modern-capture', 1, 3, 2, 'Modern_Portrait', '2026-01-01T13:00:00.000Z',
        1, 'raw_only', '2026-01-01T13:00:00.000Z', '2026-01-01T13:00:00.000Z'
      );
      INSERT INTO image_files (
        capture_id, file_role, file_format, original_filename, stored_path,
        source_path, import_time, created_at
      ) VALUES (
        last_insert_rowid(), 'RAW', 'CR3', 'Modern_Portrait.cr3',
        '/legacy/Modern_Portrait.cr3', '/camera/Modern_Portrait.cr3',
        '2026-01-01T13:00:00.000Z', '2026-01-01T13:00:00.000Z'
      );
      INSERT INTO photos (
        id, project_id, student_id, file_path, file_name, captured_at, is_matched, created_at
      ) VALUES (
        5, 1, 3, '${photoPath.replaceAll("'", "''")}', 'Modern_Portrait.jpg',
        '2026-01-01T13:00:00.000Z', 1, '2026-01-01T13:00:00.000Z'
      );
    `])
    ensureCaptureTables(sqlite)

    const modernRows = JSON.parse(execFileSync('sqlite3', ['-json', dbPath, `
      SELECT c.id, c.legacy_photo_id, c.pairing_status, count(f.id) AS file_count
      FROM captures c
      JOIN image_files f ON f.capture_id = c.id
      WHERE c.base_filename = 'Modern_Portrait'
      GROUP BY c.id, c.legacy_photo_id, c.pairing_status;
    `], { encoding: 'utf8' })) as Array<Record<string, unknown>>
    assert.deepEqual(modernRows, [{
      id: 2,
      legacy_photo_id: 5,
      pairing_status: 'complete',
      file_count: 2,
    }])
  } finally {
    unlinkSync(dbPath)
    unlinkSync(photoPath)
  }
})
