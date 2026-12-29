const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('joyjoyTable', {
  onState: (listener) => {
    ipcRenderer.removeAllListeners('table')
    ipcRenderer.on('table', (_e, state) => listener(state))
    ipcRenderer.send('table:ready')
  },
  close: () => ipcRenderer.send('table:close'),
})
