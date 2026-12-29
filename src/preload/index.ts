import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge } from '../shared/api'

// The only door between the page and the computer.
const bridge: Bridge = {
  call: (name, args) => ipcRenderer.invoke('call', name, args),
  on: (event, listener) => {
    ipcRenderer.on('event', (_source, name: string, data: unknown) => {
      if (name === event) listener(data)
    })
  },
  beforeClose: (work) => {
    ipcRenderer.on('closing', () => void work().then((saved) => ipcRenderer.send('saved', saved)))
  }
}

contextBridge.exposeInMainWorld('app', bridge)
