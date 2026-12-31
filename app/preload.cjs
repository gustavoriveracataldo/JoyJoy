const { contextBridge, ipcRenderer } = require('electron')

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('setup', { setServer: (text) => ipcRenderer.invoke('server:set', text) })
} else {
  contextBridge.exposeInMainWorld('joyjoy', {
    ...ipcRenderer.sendSync('info'),
    getDevice: (userId) => ipcRenderer.invoke('device:get', userId),
    setDevice: (userId, device) => ipcRenderer.invoke('device:set', userId, device),
    startNative: (token) => ipcRenderer.invoke('native:start', token),
    stopNative: () => ipcRenderer.invoke('native:stop'),
    allowPads: () => ipcRenderer.invoke('pads:allow'),
    screens: () => ipcRenderer.invoke('screens'),
    capture: (sourceId) => ipcRenderer.invoke('capture', sourceId),
    input: (message) => ipcRenderer.send('input', message),
    onInput: (listener) => {
      ipcRenderer.removeAllListeners('input')
      ipcRenderer.on('input', (_e, message) => listener(message))
    },
    audio: () => ipcRenderer.invoke('audio:get'),
    appIcon: (which) => ipcRenderer.invoke('audio:icon', which),
    setMuted: (apps) => ipcRenderer.invoke('audio:set', apps),
    startMix: (listener) => {
      ipcRenderer.removeAllListeners('mix')
      ipcRenderer.on('mix', (_e, pcm) => listener(pcm))
      return ipcRenderer.invoke('mix:start')
    },
    stopMix: () => {
      ipcRenderer.removeAllListeners('mix')
      return ipcRenderer.invoke('mix:stop')
    },
    setSharing: (on, busy) => ipcRenderer.send('sharing', on, busy),
    setAutostart: (on) => ipcRenderer.invoke('autostart', on),
    notify: (title, body) => ipcRenderer.send('notify', title, body),
    changeServer: () => ipcRenderer.send('server:change'),
  })
}
