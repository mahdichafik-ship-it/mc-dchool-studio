// Exercise the actual CommonJS output, not the TypeScript source imports.
// Stop before Electron readiness so this cannot open a window or a database.
const assert = require('node:assert/strict')
const electronPath = require.resolve('electron')
let reachedReady = false
require.cache[electronPath] = {
  loaded: true,
  exports: {
    app: {
      isPackaged: true,
      on() {},
      whenReady() {
        reachedReady = true
        return new Promise(() => {})
      },
    },
    protocol: { registerSchemesAsPrivileged() {} },
  },
}
require('../out/main/index.js')
assert.ok(reachedReady, 'Desktop main bundle must load through app.whenReady registration')
