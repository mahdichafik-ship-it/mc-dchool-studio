const handlers = new Map()

export const app = {
  getPath(name) {
    if (name === 'userData') return process.env.MC_SCHOOL_STUDIO_TEST_USER_DATA_DIR
    if (name === 'home') return process.env.MC_SCHOOL_STUDIO_TEST_HOME_DIR
    return process.env.MC_SCHOOL_STUDIO_TEST_USER_DATA_DIR
  },
  getName: () => 'batch-qr-import-test',
  isPackaged: false,
  on: () => {},
  whenReady: async () => {},
}

export const BrowserWindow = {
  getAllWindows: () => [],
  fromWebContents: () => null,
}

export const dialog = {
  showOpenDialog: async () => ({
    canceled: false,
    filePaths: [process.env.MC_SCHOOL_STUDIO_TEST_CARD_DIR],
  }),
}

export const ipcMain = {
  handlers,
  handle: (channel, handler) => handlers.set(channel, handler),
  on: () => {},
}

export const safeStorage = {
  isEncryptionAvailable: () => false,
}

export const shell = {}
export const protocol = {}
