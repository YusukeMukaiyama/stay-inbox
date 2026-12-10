import { Script } from 'node:vm'
import { UI_SCRIPT } from '../../src/managed/ui'

// Parse the exact script shipped by the Worker; this makes no browser/API calls.
new Script(UI_SCRIPT, { filename: 'managed-app.js' })
console.log('managed_ui_syntax_ok')
