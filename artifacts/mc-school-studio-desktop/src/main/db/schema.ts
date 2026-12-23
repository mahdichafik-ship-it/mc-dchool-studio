import { sql } from 'drizzle-orm'
import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core'
import type {
  BatchQrImportItemStatus,
  BatchQrImportQrStatus,
  BatchQrImportStatus,
  BatchQrImportTimeSource,
} from '../../shared/types'

export const projectsTable = sqliteTable('projects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  cloudId: integer('cloud_id'),
  schoolName: text('school_name').notNull(),
  projectType: text('project_type').$type<'school' | 'corporate'>().notNull().default('school'),
  photoStoragePolicyVersion: integer('photo_storage_policy_version').notNull().default(1),
  photoDate: text('photo_date'),
  address: text('address'),
  contactName: text('contact_name'),
  contactEmail: text('contact_email'),
  contactPhone: text('contact_phone'),
  notes: text('notes'),
  watchFolder: text('watch_folder'),
  finishedAt: text('finished_at'),
  syncStatus: text('sync_status')
    .$type<'active' | 'finished_local' | 'syncing' | 'sync_failed' | 'synced'>()
    .notNull()
    .default('active'),
  syncCompletedFiles: integer('sync_completed_files').notNull().default(0),
  syncTotalFiles: integer('sync_total_files').notNull().default(0),
  syncFailedFiles: integer('sync_failed_files').notNull().default(0),
  syncError: text('sync_error'),
  archivedAt: text('archived_at'),
  localFilesDeletedAt: text('local_files_deleted_at'),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
  updatedAt: text('updated_at').notNull().default(new Date().toISOString()),
})

export const classesTable = sqliteTable('classes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  cloudId: integer('cloud_id'),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  className: text('class_name').notNull(),
  nameSyncPending: integer('name_sync_pending', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
  updatedAt: text('updated_at').notNull().default(new Date().toISOString()),
})

export const studentsTable = sqliteTable('students', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  cloudId: integer('cloud_id'),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  classId: integer('class_id')
    .notNull()
    .references(() => classesTable.id, { onDelete: 'cascade' }),
  classSyncPending: integer('class_sync_pending', { mode: 'boolean' }).notNull().default(false),
  firstName: text('first_name').notNull(),
  lastName: text('last_name').notNull(),
  generatedStudentId: text('generated_student_id').notNull(),
  schoolId: text('school_id'),
  email: text('email'),
  phone: text('phone'),
  secondaryEmail: text('secondary_email'),
  guardianFirstName: text('guardian_first_name'),
  guardianLastName: text('guardian_last_name'),
  company: text('company'),
  addressLine1: text('address_line_1'),
  addressLine2: text('address_line_2'),
  city: text('city'),
  stateProvince: text('state_province'),
  zipPostalCode: text('zip_postal_code'),
  country: text('country'),
  contactNote: text('contact_note'),
  jobTitle: text('job_title'),
  officeLocation: text('office_location'),
  photoSession: text('photo_session'),
  captureNotes: text('capture_notes'),
  simpleQr: text('simple_qr'),
  jsonQr: text('json_qr'),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
  updatedAt: text('updated_at').notNull().default(new Date().toISOString()),
}, (table) => [
  uniqueIndex('students_project_generated_student_id_ci').on(
    table.projectId,
    sql`lower(${table.generatedStudentId})`,
  ),
])

/** Editable photographer groups. A default group is created for each class. */
export const groupsTable = sqliteTable('groups', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  cloudId: integer('cloud_id'),
  projectId: integer('project_id').notNull().references(() => projectsTable.id, { onDelete: 'cascade' }),
  classId: integer('class_id').references(() => classesTable.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  isDefaultClassGroup: integer('is_default_class_group', { mode: 'boolean' }).notNull().default(false),
  membershipDirty: integer('membership_dirty', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
  updatedAt: text('updated_at').notNull().default(new Date().toISOString()),
})

export const groupMembersTable = sqliteTable('group_members', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  groupId: integer('group_id').notNull().references(() => groupsTable.id, { onDelete: 'cascade' }),
  studentId: integer('student_id').notNull().references(() => studentsTable.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
})

// Kept separate from the legacy captures model for forward-compatible group
// review/upload APIs. The existing captures.group_id remains a compatibility
// column and is intentionally not removed.
export const groupCapturesTable = sqliteTable('group_captures', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  captureKey: text('capture_key').notNull().unique(),
  projectId: integer('project_id').notNull().references(() => projectsTable.id, { onDelete: 'cascade' }),
  classId: integer('class_id').references(() => classesTable.id, { onDelete: 'set null' }),
  groupId: integer('group_id').notNull().references(() => groupsTable.id, { onDelete: 'cascade' }),
  baseFilename: text('base_filename').notNull(),
  capturedAt: text('captured_at').notNull(),
  pairingStatus: text('pairing_status').notNull().default('pending'),
  rating: integer('rating').notNull().default(0),
  reviewSyncPending: integer('review_sync_pending', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
  updatedAt: text('updated_at').notNull().default(new Date().toISOString()),
})

export const groupCaptureFilesTable = sqliteTable('group_capture_files', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  captureId: integer('capture_id').notNull().references(() => groupCapturesTable.id, { onDelete: 'cascade' }),
  fileRole: text('file_role').$type<'JPEG' | 'RAW'>().notNull(),
  fileFormat: text('file_format').notNull(),
  originalFilename: text('original_filename').notNull(),
  storedPath: text('stored_path').notNull(),
  sourcePath: text('source_path'),
  fileSize: integer('file_size'),
  uploadStatus: text('upload_status').$type<'pending' | 'uploading' | 'done' | 'error' | null>(),
  fileUrl: text('file_url'),
  galleryReady: integer('gallery_ready', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
})

export const photosTable = sqliteTable('photos', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  studentId: integer('student_id')
    .references(() => studentsTable.id, { onDelete: 'set null' }),
  filePath: text('file_path').notNull(),
  fileName: text('file_name').notNull(),
  capturedAt: text('captured_at').notNull(),
  isMatched: integer('is_matched', { mode: 'boolean' }).notNull().default(false),
  // null = not queued, 'pending' = queued, 'uploading' = in progress, 'done' = success, 'error' = failed
  uploadStatus: text('upload_status').$type<'pending' | 'uploading' | 'done' | 'error' | null>(),
  // URL returned by the cloud API after a successful upload
  fileUrl: text('file_url'),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
})

export const capturesTable = sqliteTable('captures', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  captureKey: text('capture_key').notNull().unique(),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  studentId: integer('student_id')
    .references(() => studentsTable.id, { onDelete: 'set null' }),
  classId: integer('class_id')
    .references(() => classesTable.id, { onDelete: 'set null' }),
  groupId: text('group_id'),
  baseFilename: text('base_filename').notNull(),
  capturedAt: text('captured_at').notNull(),
  sequence: integer('sequence'),
  favorite: integer('favorite', { mode: 'boolean' }).notNull().default(false),
  rejected: integer('rejected', { mode: 'boolean' }).notNull().default(false),
  selected: integer('selected', { mode: 'boolean' }).notNull().default(false),
  rating: integer('rating').notNull().default(0),
  colorLabel: text('color_label').$type<'none' | 'red' | 'yellow' | 'green' | 'blue' | 'purple'>().notNull().default('none'),
  reviewSyncPending: integer('review_sync_pending', { mode: 'boolean' }).notNull().default(false),
  notes: text('notes'),
  shootSessionId: text('shoot_session_id'),
  cameraSerial: text('camera_serial'),
  assignmentLocked: integer('assignment_locked', { mode: 'boolean' }).notNull().default(false),
  pairingStatus: text('pairing_status')
    .$type<'pending' | 'jpeg_only' | 'raw_only' | 'complete' | 'unpaired'>()
    .notNull()
    .default('pending'),
  cropX: integer('crop_x').notNull().default(0),
  cropY: integer('crop_y').notNull().default(0),
  cropScale: integer('crop_scale').notNull().default(100),
  aspectRatio: text('aspect_ratio').notNull().default('original'),
  straightenAngle: integer('straighten_angle').notNull().default(0),
  rotation: integer('rotation').notNull().default(0),
  reframePending: integer('reframe_pending', { mode: 'boolean' }).notNull().default(false),
  legacyPhotoId: integer('legacy_photo_id').references(() => photosTable.id, { onDelete: 'set null' }),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
  updatedAt: text('updated_at').notNull().default(new Date().toISOString()),
})

export const imageFilesTable = sqliteTable('image_files', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  captureId: integer('capture_id')
    .notNull()
    .references(() => capturesTable.id, { onDelete: 'cascade' }),
  fileRole: text('file_role').$type<'JPEG' | 'RAW'>().notNull(),
  fileFormat: text('file_format').notNull(),
  originalFilename: text('original_filename').notNull(),
  storedPath: text('stored_path').notNull(),
  sourcePath: text('source_path'),
  fileSize: integer('file_size'),
  checksum: text('checksum'),
  importTime: text('import_time').notNull(),
  uploadStatus: text('upload_status').$type<'pending' | 'uploading' | 'done' | 'error' | null>(),
  fileUrl: text('file_url'),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
})

export const qrMarkersTable = sqliteTable('qr_markers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  studentId: integer('student_id')
    .notNull()
    .references(() => studentsTable.id, { onDelete: 'cascade' }),
  filePath: text('file_path').notNull(),
  fileName: text('file_name').notNull(),
  sourcePath: text('source_path').notNull().unique(),
  capturedAt: text('captured_at').notNull(),
  cameraId: text('camera_id'),
  receivedAt: text('received_at').notNull().default(new Date().toISOString()),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
})

export const batchQrImportBatchesTable = sqliteTable('batch_qr_import_batches', {
  id: text('id').primaryKey(),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  sourceLabel: text('source_label').notNull(),
  status: text('status').$type<BatchQrImportStatus>().notNull().default('scanning'),
  totalFiles: integer('total_files').notNull().default(0),
  processedFiles: integer('processed_files').notNull().default(0),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
  updatedAt: text('updated_at').notNull().default(new Date().toISOString()),
}, (table) => [
  index('batch_qr_import_batches_project_updated').on(table.projectId, table.updatedAt),
])

export const batchQrImportItemsTable = sqliteTable('batch_qr_import_items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  batchId: text('batch_id')
    .notNull()
    .references(() => batchQrImportBatchesTable.id, { onDelete: 'cascade' }),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  sequenceId: text('sequence_id'),
  fileOrder: integer('file_order').notNull(),
  sourcePath: text('source_path').notNull(),
  stagedPath: text('staged_path').notNull(),
  thumbnailPath: text('thumbnail_path'),
  archivePath: text('archive_path'),
  fileName: text('file_name').notNull(),
  fileRole: text('file_role').$type<'JPEG' | 'RAW'>().notNull(),
  capturedAt: text('captured_at'),
  timeSource: text('time_source').$type<BatchQrImportTimeSource>().notNull(),
  cameraLabel: text('camera_label'),
  contentHash: text('content_hash').notNull(),
  qrStatus: text('qr_status').$type<BatchQrImportQrStatus>().notNull().default('none'),
  qrPayload: text('qr_payload'),
  qrProjectName: text('qr_project_name'),
  qrClassName: text('qr_class_name'),
  detectedStudentId: integer('detected_student_id')
    .references(() => studentsTable.id, { onDelete: 'set null' }),
  studentId: integer('student_id')
    .references(() => studentsTable.id, { onDelete: 'set null' }),
  status: text('status').$type<BatchQrImportItemStatus>().notNull().default('needs_review'),
  reason: text('reason'),
  portraitConfirmed: integer('portrait_confirmed', { mode: 'boolean' }).notNull().default(false),
  isQrSlate: integer('is_qr_slate', { mode: 'boolean' }).notNull().default(false),
  manualOverride: integer('manual_override', { mode: 'boolean' }).notNull().default(false),
  importedPhotoId: integer('imported_photo_id')
    .references(() => photosTable.id, { onDelete: 'set null' }),
  importedCaptureId: integer('imported_capture_id')
    .references(() => capturesTable.id, { onDelete: 'set null' }),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
  updatedAt: text('updated_at').notNull().default(new Date().toISOString()),
}, (table) => [
  uniqueIndex('batch_qr_import_items_batch_source').on(table.batchId, table.sourcePath),
  index('batch_qr_import_items_batch_order').on(table.batchId, table.fileOrder),
  index('batch_qr_import_items_project_hash').on(table.projectId, table.contentHash),
])

export const batchQrImportEventsTable = sqliteTable('batch_qr_import_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  batchId: text('batch_id')
    .notNull()
    .references(() => batchQrImportBatchesTable.id, { onDelete: 'cascade' }),
  itemId: integer('item_id')
    .references(() => batchQrImportItemsTable.id, { onDelete: 'set null' }),
  eventType: text('event_type').notNull(),
  sourceFileName: text('source_file_name'),
  previousStudentId: integer('previous_student_id'),
  newStudentId: integer('new_student_id'),
  details: text('details'),
  createdAt: text('created_at').notNull().default(new Date().toISOString()),
}, (table) => [
  index('batch_qr_import_events_batch_time').on(table.batchId, table.createdAt),
])

export const wirelessAssignmentQueueTable = sqliteTable('wireless_assignment_queue', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  cameraId: text('camera_id').notNull(),
  photoId: integer('photo_id')
    .notNull()
    .unique()
    .references(() => photosTable.id, { onDelete: 'cascade' }),
  sourcePath: text('source_path').notNull().unique(),
  fileName: text('file_name').notNull(),
  capturedAtMs: integer('captured_at_ms'),
  receivedAtMs: integer('received_at_ms'),
  state: text('state').$type<'pending' | 'uncertain' | 'assigned' | 'manual'>().notNull(),
  reason: text('reason').notNull(),
  assignedStudentId: integer('assigned_student_id').references(() => studentsTable.id, { onDelete: 'set null' }),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const wirelessAssignmentEventsTable = sqliteTable('wireless_assignment_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  cameraId: text('camera_id').notNull(),
  photoId: integer('photo_id').references(() => photosTable.id, { onDelete: 'set null' }),
  fileName: text('file_name').notNull(),
  eventType: text('event_type')
    .$type<'hold' | 'late_qr_resolution' | 'manual_assignment' | 'uncertain' | 'qr_marker'>()
    .notNull(),
  fromStudentId: integer('from_student_id').references(() => studentsTable.id, { onDelete: 'set null' }),
  toStudentId: integer('to_student_id').references(() => studentsTable.id, { onDelete: 'set null' }),
  details: text('details'),
  eventAt: text('event_at').notNull(),
})

export const wirelessStudentSelectionEventsTable = sqliteTable('wireless_student_selection_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id')
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  cameraId: text('camera_id').notNull(),
  studentId: integer('student_id').references(() => studentsTable.id, { onDelete: 'set null' }),
  mode: text('mode').$type<'selection' | 'qr'>().notNull(),
  selectedAtMs: integer('selected_at_ms').notNull(),
  createdAt: text('created_at').notNull(),
})

export const settingsTable = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})
