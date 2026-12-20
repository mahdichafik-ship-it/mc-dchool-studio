import { createRequire } from 'node:module'
import { resolveWatchFolders } from '../lib/watchFolders'
import {
  listLanIpv4Addresses,
  WirelessSpoolReceiver,
  type WirelessCameraInput,
  type WirelessSpoolStatus,
  type WirelessSpoolStartInput,
} from '../lib/wirelessSpool'
import { getDb } from '../db'
import { projectsTable } from '../db/schema'
import { eq } from 'drizzle-orm'

const { ipcMain, powerSaveBlocker, BrowserWindow } =
  createRequire(import.meta.url)('electron') as typeof import('electron')

let receiver: WirelessSpoolReceiver | null = null

function getReceiver(): WirelessSpoolReceiver {
  if (!receiver) {
    receiver = new WirelessSpoolReceiver({
      start: () => powerSaveBlocker.start('prevent-display-sleep'),
      stop: (id) => {
        if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id)
      },
    }, (status) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send('wirelessSpool:status', status)
        }
      }
    })
  }
  return receiver
}

export function registerWirelessSpoolHandlers(): void {
  ipcMain.handle('wirelessSpool:listAddresses', () => listLanIpv4Addresses())
  ipcMain.handle('wirelessSpool:getStatus', () => getReceiver().getStatus())
  ipcMain.handle(
    'wirelessSpool:start',
    async (_event, input: { projectId?: unknown; address?: unknown; cameras?: unknown }): Promise<WirelessSpoolStatus> => {
      if (!Number.isInteger(input?.projectId) || typeof input.address !== 'string') {
        throw new Error('Choose a project and local network address')
      }
      if (!listLanIpv4Addresses().some((item) => item.address === input.address)) {
        throw new Error('Choose an active private IPv4 address on this Mac')
      }
      if (
        !Array.isArray(input.cameras)
        || input.cameras.some((camera) =>
          !camera || typeof camera !== 'object' || typeof camera.label !== 'string')
      ) {
        throw new Error('Provide one or more camera names')
      }
      const cameras = input.cameras as WirelessCameraInput[]
      const project = getDb()
        .select()
        .from(projectsTable)
        .where(eq(projectsTable.id, input.projectId as number))
        .get()
      if (!project) throw new Error('The selected project was not found on this Mac')
      if (project.finishedAt) throw new Error('Finished projects cannot receive new photos')
      if (!project.watchFolder) {
        throw new Error('Set the project Watch Folder before starting Wireless Spool')
      }
      const resolved = resolveWatchFolders(project.watchFolder, () => false)
      const jpegFolder = resolved.mode === 'dual' ? resolved.paths[0] : resolved.root
      const startInput: WirelessSpoolStartInput = {
        projectId: project.id,
        address: input.address,
        jpegFolder,
        cameras,
      }
      return getReceiver().start(startInput)
    },
  )
  ipcMain.handle('wirelessSpool:stop', () => getReceiver().stop())
}

export async function stopWirelessSpoolForShutdown(): Promise<void> {
  if (receiver?.getStatus().running) await receiver.stop()
}

export async function stopWirelessSpoolForProject(projectId: number): Promise<void> {
  if (receiver?.getStatus().projectId === projectId) await receiver.stop()
}
