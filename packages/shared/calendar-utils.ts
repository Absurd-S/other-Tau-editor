export { startOfWeek } from "./src/utils/startOfWeek";
export * from "./src/utils/eventLayoutAlgorithm";
export {
  calendarOccurrencesInRange,
  nextCalendarOccurrence,
  calendarDayDifference,
  addCalendarDays,
  sameCalendarRecurrencePattern,
  shiftCalendarRecurrence,
  type CalendarOccurrencesOptions,
  type CalendarRecurrenceRule,
} from "./src/utils/calendarRecurrence";
export { localEventInstant } from "./src/utils/localEventInstant";
export {
  MAX_EVENT_LOCATION_LENGTH,
  normalizeEventLocation,
  truncateEventLocation,
} from "./src/utils/eventLocation";

export type CalendarEventEditField =
  | "title"
  | "calendarId"
  | "time"
  | "color"
  | "location"
  | "detail";
