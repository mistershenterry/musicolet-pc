const { app, BrowserWindow, ipcMain, dialog, shell, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { Library, trackId } = require('./library');
const { registerSchemes, handleProtocol } = require('./protocol');
const { DiscordPresence } = require('./discord');
const { CoverLookup } = require('./coverlookup');
const { CoverUploader } = require('./coverupload');
const { Updater } = require('./updater');

const discord = new DiscordPresence();
const updater = new Updater();
const { Bulletin } = require('./bulletin');
let bulletin = null;
const { Downloads } = require('./downloads');
let downloads = null;
const { FfmpegFx } = require('./ffmpeg');
let fx = null;

registerSchemes();

// Optional: keep the library/settings in a custom folder (e.g. for a portable install).
if (process.env.MUSICOLET_PC_DATA) app.setPath('userData', path.resolve(process.env.MUSICOLET_PC_DATA));

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
let win = null;
let library = null;

const userFile = (name) => path.join(app.getPath('userData'), name);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

function createWindow() {
  const saved = readJson(userFile('window.json'), {});
  win = new BrowserWindow({
    width: saved.width || 1280,
    height: saved.height || 800,
    x: saved.x,
    y: saved.y,
    minWidth: 940,
    minHeight: 600,
    title: 'Musicolet PC',
    backgroundColor: '#121214',
    icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (saved.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('close', () => {
    const b = win.getNormalBounds();
    writeJson(userFile('window.json'), { ...b, maximized: win.isMaximized() });
  });
  // Links should never navigate the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadURL('mco://app/index.html');
}

function registerIpc() {
  ipcMain.handle('state:load', () => readJson(userFile('state.json'), null));
  ipcMain.handle('state:save', (_e, state) => writeJson(userFile('state.json'), state));
  ipcMain.on('state:saveSync', (e, state) => {
    try {
      writeJson(userFile('state.json'), state);
    } finally {
      e.returnValue = true;
    }
  });

  ipcMain.handle('library:get', () => library.get());
  ipcMain.handle('fx:status', (_e, force) => fx.detect(!!force));
  ipcMain.handle('fx:render', async (_e, req) => {
    try {
      return await fx.render(req);
    } catch (err) {
      return { error: err.message || String(err), stopped: !!err.stopped };
    }
  });
  ipcMain.handle('library:addFolder', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Add music folder',
      properties: ['openDirectory', 'multiSelections'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return library.addRoots(res.filePaths);
  });
  ipcMain.handle('library:removeFolder', (_e, dir) => library.removeRoot(dir));
  ipcMain.handle('library:scan', (e) =>
    library.scan((p) => {
      if (!e.sender.isDestroyed()) e.sender.send('library:progress', p);
    }),
  );

  ipcMain.handle('track:details', (_e, id) => library.details(id));
  ipcMain.handle('track:lyrics', (_e, id) => library.lyrics(id));
  ipcMain.handle('track:writeTags', async (_e, ids, changes) => {
    try {
      return await library.writeTags(ids, changes);
    } catch (err) {
      return { error: String(err.message || err) };
    }
  });
  ipcMain.handle('track:trash', async (_e, ids) => {
    const removed = [];
    for (const id of ids) {
      const t = library.get().tracks[id];
      if (!t) continue;
      try {
        await shell.trashItem(t.path);
        removed.push(id);
      } catch {
        // leave it in the library if it could not be moved
      }
    }
    library.removeTracks(removed);
    return removed;
  });

  ipcMain.handle('discord:configure', (_e, cfg) => discord.configure(cfg));
  ipcMain.handle('discord:status', () => discord.status());
  ipcMain.on('discord:update', (_e, np) => discord.update(np));

  ipcMain.handle('update:state', () => updater.state);
  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:install', () => updater.install());

  ipcMain.handle('bulletin:get', () => bulletin.state);
  ipcMain.handle('bulletin:check', () => bulletin.check());

  ipcMain.handle('downloads:catalog', async (_e, force) => {
    try {
      return await downloads.catalog(force);
    } catch (err) {
      // e.g. the catalog arrived broken: count it as the Song Library being down.
      return { songs: [], failure: { code: -1, message: 'Song Library is down. Check in tomorrow!' }, error: String(err?.message || err) };
    }
  });
  ipcMain.handle('downloads:enqueue', (_e, id) => downloads.enqueue(id));
  ipcMain.handle('downloads:state', () => downloads.state());
  // Song suggestions.
  ipcMain.handle('suggest:status', () => downloads.suggestionStatus());
  ipcMain.handle('suggest:send', (_e, data) => downloads.suggest(data));

  ipcMain.handle('shell:showInFolder', (_e, file) => shell.showItemInFolder(file));

  ipcMain.handle('dialog:pickImage', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Choose album art',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png'] }],
    });
    if (res.canceled || !res.filePaths.length) return null;
    const file = res.filePaths[0];
    const mime = /\.png$/i.test(file) ? 'image/png' : 'image/jpeg';
    return { path: file, dataUrl: `data:${mime};base64,${fs.readFileSync(file).toString('base64')}` };
  });

  ipcMain.handle('cover:save', async (_e, coverName, suggested) => {
    const src = path.join(library.coverDir, path.basename(coverName));
    if (!fs.existsSync(src)) return false;
    const ext = path.extname(src);
    const res = await dialog.showSaveDialog(win, {
      title: 'Save album art',
      defaultPath: (suggested || 'cover').replace(/[\\/:*?"<>|]/g, '_') + ext,
    });
    if (res.canceled || !res.filePath) return false;
    fs.copyFileSync(src, res.filePath);
    return true;
  });

  ipcMain.handle('playlist:export', async (_e, name, ids) => {
    const res = await dialog.showSaveDialog(win, {
      title: 'Export playlist',
      defaultPath: name.replace(/[\\/:*?"<>|]/g, '_') + '.m3u8',
      filters: [{ name: 'M3U playlist', extensions: ['m3u8', 'm3u'] }],
    });
    if (res.canceled || !res.filePath) return false;
    const tracks = library.get().tracks;
    const lines = ['#EXTM3U'];
    for (const id of ids) {
      const t = tracks[id];
      if (!t) continue;
      lines.push(`#EXTINF:${Math.round(t.duration || -1)},${t.artist ? t.artist + ' - ' : ''}${t.title}`);
      lines.push(t.path);
    }
    fs.writeFileSync(res.filePath, lines.join('\r\n') + '\r\n', 'utf8');
    return true;
  });

  ipcMain.handle('playlist:import', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Import playlist',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'M3U playlist', extensions: ['m3u8', 'm3u'] }],
    });
    if (res.canceled) return [];
    return res.filePaths.map((file) => {
      const base = path.dirname(file);
      const ids = fs
        .readFileSync(file, 'utf8')
        .replace(/^﻿/, '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
        .map((l) => trackId(path.resolve(base, l.replace(/^file:\/\/\/?/, ''))));
      return { name: path.basename(file, path.extname(file)), ids };
    });
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  // Lets Windows group the taskbar button and pinned shortcut under our own icon instead of Electron's.
  // Runs from the source folder (`npm start`, tests) get their own id: when they show a notification, Electron adds an
  // "Electron" Start Menu shortcut with Electron's icon for that id, and with the installed app's id Windows would then
  // show Electron's icon on the installed app's taskbar button.
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.mistershenterry.musicoletpc' + (app.isPackaged ? '' : '.source'));
  }

  // A small Windows notification. Clicking it brings the app to the front and opens `go` ('library' or 'update').
  // Shown notifications are kept referenced until they close, or Windows' click would reach a collected object.
  const shownNotes = new Set();
  const notify = (title, body, go) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, icon: path.join(__dirname, '..', 'assets', 'icon.png') });
    shownNotes.add(n);
    n.on('click', () => {
      shownNotes.delete(n);
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send('app:navigate', go);
    });
    n.on('close', () => shownNotes.delete(n));
    n.show();
  };

  app.whenReady().then(() => {
    library = new Library(app.getPath('userData'));
    // Songs downloaded from the Song Library are stored encrypted in the library's vault (see vault.js).
    downloads = new Downloads(library, app.getPath('userData'), (channel, payload) => {
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    });
    discord.covers = new CoverLookup(userFile('discord-covers.json'));
    discord.uploader = new CoverUploader(library.coverDir, userFile('discord-uploads.json'));
    bulletin = new Bulletin(userFile('bulletin.json'));
    fx = new FfmpegFx(app.getPath('userData'), library, (channel, payload) => {
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    });
    handleProtocol({
      rendererDir: RENDERER_DIR,
      coverDir: library.coverDir,
      isAllowedMedia: (file) => library.isAllowedMedia(file),
      vaultInfo: (file) => library.vaultInfo(file),
      vault: library.vault,
      songCover: (rel) => downloads.cover(rel),
      fxInfo: (key) => fx.info(key),
    });
    registerIpc();
    createWindow();
    let notifiedUpdate = null;
    updater.start((state) => {
      if (win && !win.isDestroyed()) win.webContents.send('update:state', state);
      // Once per new version while the app is open.
      if (state.state === 'available' && notifiedUpdate !== state.version) {
        notifiedUpdate = state.version;
        notify('There is an update available!', `Version ${state.version} is ready to install.`, 'update');
      }
    });
    downloads.watchCatalog((count) =>
      notify('The Song Library has updated!', count === 1 ? '1 song available to download!' : `${count} songs available to download!`, 'library'),
    );
    bulletin.start((state) => {
      if (win && !win.isDestroyed()) win.webContents.send('bulletin:state', state);
    });
  });

  app.on('window-all-closed', () => app.quit());

  let presenceCleared = false;
  app.on('before-quit', (e) => {
    if (presenceCleared) return;
    presenceCleared = true;
    e.preventDefault();
    // Remove the "Listening to" status before exiting (don't wait more than a second).
    Promise.race([discord.disconnect(), new Promise((r) => setTimeout(r, 1000))]).finally(() => app.quit());
  });
}
