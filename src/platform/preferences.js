import { SWITCHES } from '../shared/modules.js'

/** Save only a declared module boolean through the Host-owned form queue. */
export async function setModuleEnabled(form, key, enabled) {
  if (!SWITCHES.some(module => module.configKey === key) || typeof enabled !== 'boolean') {
    throw new TypeError('Unknown module switch or non-boolean value')
  }
  return await form.set(key, enabled)
}
