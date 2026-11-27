import { registerCollaboration } from './collaboration-host.js'

export const name = 'my-dsh/ui-prototype'
export const inject = ['connection', 'sessionController', 'fs', 'sandboxPolicy']
export const apply = registerCollaboration
