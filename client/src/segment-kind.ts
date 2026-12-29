// How each kind of segment looks and reads: its colour family, its icon and
// its name. One place, so a new kind of booking shows up consistently in
// the itinerary, the Today panel, the forms and the preview.
import { PATHS } from "./icons";
import { tr } from "./i18n";

// One hue per kind (theme.css --c-*): a flight, a stay, ground transport,
// a booked show, a meal or a sight is told apart at a glance. Red stays for
// problems only.
export type Cat = "flight" | "hotel" | "transit" | "activity" | "food" | "sight" | "gap";

export const CAT_COLORS: Record<Cat, { fg: string; soft: string }> = {
  flight: { fg: "var(--c-flight)", soft: "var(--c-flight-soft)" },
  hotel: { fg: "var(--c-hotel)", soft: "var(--c-hotel-soft)" },
  transit: { fg: "var(--c-transit)", soft: "var(--c-transit-soft)" },
  activity: { fg: "var(--c-activity)", soft: "var(--c-activity-soft)" },
  food: { fg: "var(--c-food)", soft: "var(--c-food-soft)" },
  sight: { fg: "var(--c-sight)", soft: "var(--c-sight-soft)" },
  gap: { fg: "var(--danger)", soft: "var(--danger-soft)" },
};

/** Every kind of booking a segment can be (a "gap" is a system card). */
export type BookingType = "flight" | "hotel" | "train" | "bus" | "ferry" | "car" | "restaurant" | "activity" | "manual";

const TYPE_LABELS: Record<string, string> = {
  get flight() { return tr("Flight", "航班"); },
  get hotel() { return tr("Hotel", "酒店"); },
  get train() { return tr("Train", "火车"); },
  get bus() { return tr("Bus", "巴士"); },
  get ferry() { return tr("Ferry", "轮渡"); },
  get car() { return tr("Car rental", "租车"); },
  get restaurant() { return tr("Restaurant", "餐厅"); },
  get activity() { return tr("Activity", "活动"); },
  // The older catch-all for ground transport, still used for transfers.
  get manual() { return tr("Transport", "交通"); },
  get gap() { return tr("Missing", "待补充"); },
};

export function segTypeLabel(type: string): string {
  return TYPE_LABELS[type] ?? tr("Item", "行程");
}

// Segments: a flight, a stay, a booked activity and a meal each have their
// own hue; everything else that moves you (train, bus, ferry, rental car,
// transfer) is ground transport.
export function segCat(seg: { type: string }): Cat {
  switch (seg.type) {
    case "gap":
      return "gap";
    case "flight":
      return "flight";
    case "hotel":
      return "hotel";
    case "activity":
      return "activity";
    case "restaurant":
      return "food";
    default:
      return "transit";
  }
}

export function segIconD(seg: { type: string }): string {
  switch (seg.type) {
    case "gap":
      return PATHS.alert;
    case "flight":
      return PATHS.plane;
    case "hotel":
      return PATHS.bed;
    case "activity":
      return PATHS.ticket;
    case "restaurant":
      return PATHS.food;
    case "car":
      return PATHS.car;
    case "bus":
      return PATHS.bus;
    case "ferry":
      return PATHS.ship;
    default:
      return PATHS.train;
  }
}

/** A leg moves the traveller between places (a rental car or a dinner does not). */
export function isLegType(type: string): boolean {
  return type === "flight" || type === "train" || type === "bus" || type === "ferry" || type === "manual";
}

export const BOOKING_TYPE_OPTIONS: Array<{ value: BookingType; label: string }> = [
  { value: "flight", get label() { return tr("Flight", "航班"); } },
  { value: "train", get label() { return tr("Train", "火车"); } },
  { value: "bus", get label() { return tr("Bus", "巴士"); } },
  { value: "ferry", get label() { return tr("Ferry", "轮渡"); } },
  { value: "manual", get label() { return tr("Other transport (transfer / private car)", "其他交通（接送 / 包车）"); } },
  { value: "car", get label() { return tr("Car rental", "租车"); } },
  { value: "hotel", get label() { return tr("Hotel / home stay", "酒店 / 民宿"); } },
  { value: "restaurant", get label() { return tr("Restaurant", "餐厅"); } },
  { value: "activity", get label() { return tr("Activity / ticket", "活动 / 门票"); } },
];

export const LEG_TYPE_OPTIONS = BOOKING_TYPE_OPTIONS.filter((o) => isLegType(o.value));

export function isBookingType(value: string): value is BookingType {
  return BOOKING_TYPE_OPTIONS.some((o) => o.value === value);
}
