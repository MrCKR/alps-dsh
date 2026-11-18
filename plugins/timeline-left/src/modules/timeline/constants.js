/** Locale namespace of this plugin. */
export const NS = 'runTimeline'
/** Most records rendered at once; older ones stay reachable through history. */
export const MAX_RECORDS = 400
/** Longest detail text kept per record. */
export const MAX_DETAIL = 6000
/** Narrowest panel worth docking beside the transcript, after handle clearance. */
export const DOCK_MIN_PANEL = 168
/** Widest the docked panel grows, so a very wide window does not stretch it. */
export const DOCK_MAX_PANEL = 340
export const STORAGE_COLLAPSED = 'dsh-run-timeline:collapsed'
