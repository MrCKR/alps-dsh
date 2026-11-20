const STRENGTH_KEY = 'alps-dsh:godot-web:wallpaper-strength'
// Read the pre-rename value until the user saves a new value.
const LEGACY_STRENGTH_KEY = 'alps-dsh:aquarium:layout:v1:wallpaper-strength'

export function readWallpaperStrength(storage) {
  for (const key of [STRENGTH_KEY, LEGACY_STRENGTH_KEY]) {
    const raw = storage.getItem(key)
    if (raw !== null && /^\d{1,3}$/.test(raw)) return Math.min(100, Number(raw))
  }
  return 55
}

export function writeWallpaperStrength(storage, strength) {
  storage.setItem(STRENGTH_KEY, String(strength))
}
