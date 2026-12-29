// Drizzle schema for Trip Organizer
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const entries = sqliteTable("entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  text: text("text").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const trips = sqliteTable("trips", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  startDate: text("start_date").notNull(), // YYYY-MM-DD
  endDate: text("end_date").notNull(),
  summary: text("summary").notNull().default(""),
  // Planning-first flow: status 'auto' derives from plan/booked segments
  // (planning / partial / booked); 'booked' can be forced manually.
  status: text("status").notNull().default("auto"),
  origin: text("origin").notNull().default(""),
  destinationsJson: text("destinations_json").notNull().default("[]"),
  partySize: integer("party_size").notNull().default(2),
  budgetText: text("budget_text"),
  transportPref: text("transport_pref").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const segments = sqliteTable("segments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull(),
  // "manual" is a generic transport leg (the older catch-all for trains,
  // buses and transfers); "gap" is a system card for a missing booking.
  type: text("type", { enum: ["flight", "hotel", "train", "bus", "ferry", "car", "restaurant", "activity", "manual", "gap"] }).notNull(),
  title: text("title").notNull(),
  subtitle: text("subtitle").notNull().default(""),
  // local wall-clock ISO like 2027-05-20T18:10 — as printed in confirmation
  startAt: text("start_at").notNull(),
  endAt: text("end_at"),
  dateLabel: text("date_label").notNull().default(""),
  startLabel: text("start_label").notNull().default(""),
  endLabel: text("end_label").notNull().default(""),
  address: text("address"),
  bookingRef: text("booking_ref"),
  provider: text("provider").notNull().default(""),
  priceText: text("price_text"),
  detailText: text("detail_text").notNull().default(""),
  alertText: text("alert_text"),
  source: text("source", { enum: ["email", "manual", "system"] }).notNull().default("email"),
  sourceMessageId: text("source_message_id"),
  userNote: text("user_note"),
  isPlan: integer("is_plan", { mode: "boolean" }).notNull().default(false),
  sortOrder: integer("sort_order").notNull().default(0),
  // A booking a later email cancelled stays stored (so the old confirmation
  // is never imported again) but is listed apart from the itinerary.
  status: text("status", { enum: ["confirmed", "cancelled"] }).notNull().default("confirmed"),
  // What a later email changed or cancelled, shown on the card until the
  // user acknowledges it; changedAt is when that was written.
  changeNote: text("change_note"),
  changedAt: integer("changed_at", { mode: "timestamp_ms" }),
  // Where the facts came from: the email's sender, subject and sent time
  // (ISO). The sent time orders two emails about the same booking.
  sourceSender: text("source_sender"),
  sourceSubject: text("source_subject"),
  sourceDate: text("source_date"),
  // Place names as the confirmation states them: `city` for a stay, meal or
  // activity; fromCity / toCity for a transport leg. Empty when unknown.
  city: text("city").notNull().default(""),
  fromCity: text("from_city").notNull().default(""),
  toCity: text("to_city").notNull().default(""),
  // Free-cancellation deadline, local wall-clock (YYYY-MM-DD or
  // YYYY-MM-DDTHH:MM) at the venue, when the confirmation states one.
  cancelBy: text("cancel_by"),
  // Set on system-derived gap cards only: the stable key of the missing
  // booking, so a card is never created twice or after the user removed it.
  autoKey: text("auto_key"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const checklistItems = sqliteTable("checklist_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull(),
  label: text("label").notNull(),
  detail: text("detail").notNull().default(""),
  dueLabel: text("due_label").notNull().default(""),
  dueDate: text("due_date"), // YYYY-MM-DD
  category: text("category", { enum: ["deadline", "prepare", "gap", "travel", "weather"] }).notNull().default("prepare"),
  isDone: integer("is_done", { mode: "boolean" }).notNull().default(false),
  sortOrder: integer("sort_order").notNull().default(0),
  // Set on items derived from the trip's bookings (check-in, cancellation
  // deadline, a missing leg…): the stable key of what the item is about and
  // the segment it belongs to. Null on items the user typed themselves.
  autoKey: text("auto_key"),
  segmentId: integer("segment_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const weatherSnapshots = sqliteTable("weather_snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull(),
  cityKey: text("city_key").notNull(),
  cityLabel: text("city_label").notNull(),
  stayLabel: text("stay_label").notNull().default(""),
  query: text("query").notNull().default(""),
  location: text("location").notNull().default(""),
  summary: text("summary").notNull().default(""),
  currentDesc: text("current_desc").notNull().default(""),
  currentTemp: real("current_temp"),
  tempUnit: text("temp_unit").notNull().default(""),
  currentHigh: real("current_high"),
  currentLow: real("current_low"),
  alertsJson: text("alerts_json").notNull().default("[]"),
  forecastJson: text("forecast_json").notNull().default("[]"),
  sourcesJson: text("sources_json").notNull().default("[]"),
  tripDaysJson: text("trip_days_json").notNull().default("[]"),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const segmentVouchers = sqliteTable("segment_vouchers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  segmentId: integer("segment_id").notNull(),
  // ctx.blobs key for runtime-stored originals (uploads / email attachments)
  blobKey: text("blob_key"),
  // build-time owned asset key for originals shipped with the artifact
  // (used by an early version only; new vouchers are always blobs)
  assetKey: text("asset_key"),
  contentType: text("content_type").notNull().default("image/jpeg"),
  label: text("label").notNull().default(""),
  source: text("source", { enum: ["email", "upload", "manual"] }).notNull().default("upload"),
  sizeBytes: integer("size_bytes"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per confirmed write batch (email-scan confirm, paste/image import,
// or the agent ingest path). The payload JSON records exactly what the batch
// created / removed / changed so `undoImportBatch` can roll that batch — and
// only that batch — back without touching earlier data.
export const importBatches = sqliteTable("import_batches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull().default("scan"), // scan | import | ingest
  summary: text("summary").notNull().default(""),
  payload: text("payload").notNull().default("{}"),
  undone: integer("undone", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// Derived cards and reminders the user removed. A key listed here is never
// derived again for that trip — deleting something must stay deleted.
export const dismissedAuto = sqliteTable("dismissed_auto", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull(),
  key: text("key").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// What became of each email (or booking) a mailbox scan has already put in
// front of the user: "imported" (written), "declined" (left unchecked,
// discarded, undone or deleted — a daily scan must not offer it again),
// "seen" (already recorded when it came up), "reviewed" (the scanner read
// it and found no booking) or "alias" (a second confirmation of a stored
// booking under another reference: that reference is the booking's other
// number). identityJson holds the booking's identity — a declined booking
// may come back through a different email — and, with it, what tells the
// booking from a look-alike (who sent it, when, whether it states a price).
export const scanLedger = sqliteTable("scan_ledger", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  messageId: text("message_id"),
  outcome: text("outcome", { enum: ["imported", "declined", "seen", "reviewed", "alias", "open"] }).notNull(),
  identityJson: text("identity_json").notNull().default("{}"),
  subject: text("subject").notNull().default(""),
  sender: text("sender").notNull().default(""),
  batchId: integer("batch_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Incremental-append notes: material that is not a
// booking (a description, a sight/menu/map screenshot) is stored as a note
// on the trip — pinned to one segment when it clearly belongs there, dated
// when it belongs to a day, otherwise trip-level. Attachments are blob keys
// of the original uploaded images, kept viewable from the note. Appending a
// note never touches segments.userNote (the user's own hand-written notes).
export const tripNotes = sqliteTable("trip_notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull(),
  segmentId: integer("segment_id"),
  date: text("date"), // YYYY-MM-DD when the note belongs to one day
  text: text("text").notNull(),
  attachmentsJson: text("attachments_json").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- travel guide (per-trip guide: questionnaire + generated plan) ----------
// One prefs row per trip: the answers that shape the guide (party, transport,
// pace, interests, food). Transport is required — it drives routing, leg
// times, and parking/transit hints.
export const guidePrefs = sqliteTable("guide_prefs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull().unique(),
  partySize: integer("party_size").notNull().default(2),
  hasKids: integer("has_kids", { mode: "boolean" }).notNull().default(false),
  hasElders: integer("has_elders", { mode: "boolean" }).notNull().default(false),
  transport: text("transport", { enum: ["car", "transit", "taxi"] }).notNull(),
  pace: text("pace", { enum: ["relaxed", "moderate", "packed"] }).notNull().default("moderate"),
  interestsJson: text("interests_json").notNull().default("[]"),
  localFood: integer("local_food", { mode: "boolean" }).notNull().default(true),
  dietNotes: text("diet_notes").notNull().default(""),
  budgetTier: text("budget_tier", { enum: ["low", "mid", "high"] }).notNull().default("mid"),
  mustVisit: text("must_visit").notNull().default(""),
  avoidText: text("avoid_text").notNull().default(""),
  // Optional free-text special requests (e.g. a hot spring, no long lines) — fed
  // verbatim into guide generation.
  specialRequests: text("special_requests").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One guide row per trip; regenerated in place (days/stops are replaced).
export const guides = sqliteTable("guides", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull().unique(),
  status: text("status", { enum: ["generating", "ready", "failed"] }).notNull().default("generating"),
  statusNote: text("status_note").notNull().default(""),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const guideDays = sqliteTable("guide_days", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  guideId: integer("guide_id").notNull(),
  tripId: integer("trip_id").notNull(),
  date: text("date").notNull(), // YYYY-MM-DD
  dateLabel: text("date_label").notNull().default(""),
  cityLabel: text("city_label").notNull().default(""),
  theme: text("theme").notNull().default(""),
  // One line only, and only when a real forecast covers this date.
  weatherNote: text("weather_note"),
  sortOrder: integer("sort_order").notNull().default(0),
});

// One stop on a day's timeline. Facts (name, rating, price, address,
// coordinates, photo) come from the Places record for placeId; the photo
// bytes are downloaded at generation time into ctx.blobs (imageBlobKey) —
// never a remote CDN URL. isAlt marks the backup restaurant of a meal slot.
export const guideStops = sqliteTable("guide_stops", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dayId: integer("day_id").notNull(),
  tripId: integer("trip_id").notNull(),
  slot: text("slot", { enum: ["morning", "lunch", "afternoon", "dinner", "evening", "stay"] }).notNull(),
  kind: text("kind", { enum: ["sight", "restaurant", "event", "hotel"] }).notNull(),
  isAlt: integer("is_alt", { mode: "boolean" }).notNull().default(false),
  name: text("name").notNull(),
  nameZh: text("name_zh").notNull().default(""),
  highlight: text("highlight").notNull().default(""),
  stayLabel: text("stay_label").notNull().default(""),
  // Connection from the previous stop: distance + mode + rough duration,
  // plus a parking hint (car) or line/direction hint (transit) when known.
  travelFromPrev: text("travel_from_prev").notNull().default(""),
  rating: real("rating"),
  ratingCount: integer("rating_count"),
  priceText: text("price_text"),
  signature: text("signature").notNull().default(""),
  needsReservation: integer("needs_reservation", { mode: "boolean" }),
  address: text("address"),
  locality: text("locality").notNull().default(""),
  lat: real("lat"),
  lng: real("lng"),
  placeId: text("place_id"),
  imageBlobKey: text("image_blob_key"),
  imageContentType: text("image_content_type"),
  // Where the image came from: a real photo of the place, or an AI-generated
  // illustration (rendered with a “Illustration” badge so the two never blur).
  imageSource: text("image_source", { enum: ["real", "ai", "none"] }).notNull().default("none"),
  // Locked by the user as must-see via a guide adjustment: later adjustments and
  // single-stop swaps must not replace / delete / move this stop.
  isLocked: integer("is_locked", { mode: "boolean" }).notNull().default(false),
  // Local special events (kind='event') are featured recommendations pinned
  // into the day they overlap; dates are the verified event run window.
  isFeatured: integer("is_featured", { mode: "boolean" }).notNull().default(false),
  eventStartDate: text("event_start_date"),
  eventEndDate: text("event_end_date"),
  eventSourceUrl: text("event_source_url"),
  sortOrder: integer("sort_order").notNull().default(0),
});

// One row per APPLIED guide adjustment. snapshotJson holds
// the complete pre-adjustment guide (guide row fields + every day row +
// every stop row, original ids and image blob keys) so undo can restore the
// guide exactly; image blobs of replaced/deleted stops are therefore kept
// until the snapshot is superseded, never deleted at apply time.
export const guideAdjustments = sqliteTable("guide_adjustments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull(),
  guideId: integer("guide_id").notNull(),
  summary: text("summary").notNull().default(""),
  opsJson: text("ops_json").notNull().default("[]"),
  snapshotJson: text("snapshot_json").notNull().default("{}"),
  undone: integer("undone", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// On-trip spending jotted down during the trip : meals, taxis,
// tickets bought on the spot. Kept apart from booked segments — confirmed costs
// stays bookings-only — and summed per currency like every other total.
export const tripExpenses = sqliteTable("trip_expenses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tripId: integer("trip_id").notNull(),
  date: text("date").notNull(), // YYYY-MM-DD
  label: text("label").notNull().default(""),
  amount: real("amount").notNull(),
  currency: text("currency").notNull().default("USD"), // ISO 4217
  category: text("category").notNull().default("other"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
