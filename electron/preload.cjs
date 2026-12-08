const { contextBridge, shell } = require('electron');

contextBridge.exposeInMainWorld('clipdonsDesktop', {
  isDesktop: true,
  platform: process.platform,
  openExternal: (url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      return shell.openExternal(url);
    }
    return Promise.resolve();
  },
});
