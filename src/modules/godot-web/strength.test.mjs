import test from 'node:test'
import assert from 'node:assert/strict'
import { readWallpaperStrength, writeWallpaperStrength } from './strength.js'

function storage(entries = {}) {
  const data = new Map(Object.entries(entries))
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
}

test('saved background opacity survives the rename until a new value is saved', () => {
  const preferences = storage({ 'alps-dsh:aquarium:layout:v1:wallpaper-strength': '72' })
  assert.equal(readWallpaperStrength(preferences), 72)
  writeWallpaperStrength(preferences, 100)
  assert.equal(readWallpaperStrength(preferences), 100)
  assert.equal(preferences.getItem('alps-dsh:godot-web:wallpaper-strength'), '100')
  writeWallpaperStrength(preferences, 0)
  assert.equal(readWallpaperStrength(preferences), 0)
})

test('invalid opacity values fall back to the default', () => {
  assert.equal(readWallpaperStrength(storage({ 'alps-dsh:godot-web:wallpaper-strength': 'corrupt' })), 55)
})
