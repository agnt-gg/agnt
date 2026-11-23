/**
 * autoUpdate — AGNT keeps itself current.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * Until 0.6.7 AGNT could DETECT a new version and could not BECOME one. It
 * polled agnt.gg, showed a banner, and opened a browser at the downloads page —
 * after which the user had to find the installer, quit, run it, and relaunch.
 * So every fix reached only the people who noticed a banner and did five manual
 * steps, and old clients accumulated in the wild.
 *
 * ---------------------------------------------------------------------------
 * WHERE THE ANSWER COMES FROM
 * ---------------------------------------------------------------------------
 * agnt.gg decides WHICH version to install; GitHub Releases holds the BYTES.
 *
 *   feed    https://agnt.gg/updates/<channel>/latest*.yml   (agnt-server update-feed.js)
 *   files   https://github.com/agnt-gg/agnt/releases/download/v<version>/AGNT-<version>-*
 *
 * The feed is what makes a shipped release controllable: stagingPercentage 0
 * pauses everyone, 10/50/100 rolls out per user, and the channel names the
 * version. Both addresses come from package.json `agntUpdate`, which the build
 * bakes into app.asar, so an installed app cannot be pointed elsewhere by an
 * environment variable.
 *
 * THE PIN. Windows builds are unsigned, so electron-updater cannot verify a
 * publisher, and the feed is served by a web server rather than signed. The
 * client therefore never downloads automatically: it reads the feed, checks that
 * EVERY file it names is  <assetBase>v<version>/AGNT-<version>-...  for exactly
 * the version the feed announced, and only then calls downloadUpdate(). A
 * compromised or misconfigured feed can at worst name a real AGNT release; it
 * cannot send an installer from anywhere else and cannot swap in AGNT-Lite
 * (v0.6.6's published feed did exactly that). sha512 in the feed is then checked
 * by electron-updater against the bytes.
 *
 * ROLLBACK. A release that turns out bad is taken back by pointing the channel
 * at the release before it with `rollback: true`. electron-updater is allowed
 * to see older versions so that this can work, and the pin decides: an older
 * version is installed only when the feed marks it a rollback AND it is exactly
 * agntUpdate.rollbackTo, the release this build replaced, written into the
 * build. Nothing else older is ever installed.
 *
 * Prerelease builds (0.6.7-rc.1) follow the `rehearsal` channel, everything else
 * `stable`. Semver orders 0.6.7-rc.1 < 0.6.7-rc.2 < 0.6.7, so a rehearsal
 * install graduates to the release on its own.
 *
 * ---------------------------------------------------------------------------
 * ONE POLICY, FOUR KINDS OF INSTALL
 * ---------------------------------------------------------------------------
 *   macOS     signed + notarized; Squirrel.Mac installs on quit, silently.
 *   AppImage  self-replaces; installs on quit, silently.
 *   deb/rpm   OFF. electron-builder writes resources/package-type and
 *             electron-updater would then install through pkexec — a root
 *             password prompt after the user closed the app. apt/dnf own those
 *             installs; they keep the agnt.gg notifier. Detected by the absence
 *             of $APPIMAGE, which only the AppImage runtime sets.
 *   Windows   NO code-signing certificate. The installer is started with a click
 *             ("Restart to update"), never behind the user's back on quit.
 *
 * ---------------------------------------------------------------------------
 * THE INVARIANT THIS FILE ENFORCES
 * ---------------------------------------------------------------------------
 * NEVER RESTART THE APP TO INSTALL AN UPDATE WHILE WORK IS RUNNING — goals, live
 * chat turns, running workflows, queued tools — unless the user says so after
 * being told what will stop. If the backend cannot say whether it is busy, that
 * is reported as "unknown", never as "idle".
 *
 * Every dependency is injected, so the decisions can be tested without Electron.
 */

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** -1, 0 or 1, by semver precedence (a prerelease sorts before its release). */
export function compareVersions(a, b) {
  const x = SEMVER.exec(String(a || '')), y = SEMVER.exec(String(b || ''));
  if (!x || !y) throw new Error(`not semver: ${!x ? a : b}`);
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) < Number(y[i]) ? -1 : 1;
  if (!x[4] || !y[4]) return x[4] === y[4] ? 0 : x[4] ? -1 : 1;
  const p = x[4].split('.'), q = y[4].split('.');
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1;
    if (q[i] === undefined) return 1;
    const n = /^\d+$/.test(p[i]), m = /^\d+$/.test(q[i]);
    if (n && m && Number(p[i]) !== Number(q[i])) return Number(p[i]) < Number(q[i]) ? -1 : 1;
    if (n !== m) return n ? -1 : 1;
    if (!n && p[i] !== q[i]) return p[i] < q[i] ? -1 : 1;
  }
  return 0;
}

/** 'rehearsal' for a prerelease build, 'stable' otherwise. */
export function channelFor(version) {
  const m = SEMVER.exec(String(version || ''));
  return m && m[4] ? 'rehearsal' : 'stable';
}

/**
 * Is this install able to update itself at all, and if not, why not?
 * @returns {{ enabled: true } | { enabled: false, reason: string }}
 */
export function updateSupport({ isPackaged, platform, env = {}, remote = false }) {
  if (!isPackaged) return { enabled: false, reason: 'dev-build' };
  if (platform === 'linux' && !env.APPIMAGE) return { enabled: false, reason: 'linux-package-manager' };
  if (!['win32', 'darwin', 'linux'].includes(platform)) return { enabled: false, reason: 'unsupported-platform' };
  void remote; // remote mode still updates THIS app; only the busy check changes
  return { enabled: true };
}

/** How this platform installs, once a download has landed. */
export function updatePolicy(platform, { needsAdmin = false } = {}) {
  return {
    // Never automatic: every download is preceded by the pin check below.
    autoDownload: false,
    // Windows waits for an explicit click (see the header). So does a Mac that
    // will ask for an administrator: quitting is not consent to a prompt, and
    // neither is leaving the app open.
    autoInstallOnAppQuit: platform !== 'win32' && !needsAdmin,
    // Lets electron-updater report an older version at all; checkUpdateInfo
    // installs one only as a marked rollback to agntUpdate.rollbackTo.
    allowDowngrade: true,
    allowPrerelease: false,
  };
}

/** Windows always needs a button. A Mac does when it needs an administrator (createUpdateState). */
export function needsExplicitInstall(platform) {
  return platform === 'win32';
}

/** How long macOS may take to prepare a downloaded update before it counts as failed. */
export const STAGING_LIMIT_MS = 10 * 60 * 1000;

/**
 * Will macOS ask for an administrator before it replaces this app? True when
 * this account cannot write to the app or to the folder holding it, false when
 * it cannot tell. Preparing an update is what raises that prompt, so where this
 * is true nothing is prepared until the person asks for the update, and the
 * banner says beforehand what macOS will want.
 */
export function macInstallNeedsAdmin({ platform, execPath, fs, path }) {
  if (platform !== 'darwin' || !execPath || !fs?.accessSync || !path) return false;
  // <folder>/AGNT.app/Contents/MacOS/AGNT
  const bundle = path.dirname(path.dirname(path.dirname(String(execPath))));
  if (!bundle.endsWith('.app')) return false;
  const refused = (target) => {
    try {
      fs.accessSync(target, fs.constants.W_OK);
      return false;
    } catch (err) {
      return err?.code === 'EACCES' || err?.code === 'EPERM';
    }
  };
  return refused(bundle) || refused(path.dirname(bundle));
}

/**
 * What to tell the person when macOS could not prepare an update. macOS words
 * an administrator prompt that was cancelled or not accepted as an error
 * number; everything else is passed on as macOS said it.
 * @returns {{ message: string, hint?: string }}
 */
export function stagingFailure(reason) {
  const said = String(reason?.message || reason);
  const code = Number(reason?.code);
  const hint = 'Retry and enter them, or use Download and keep AGNT in the Applications folder inside your home folder, where updating needs no password.';
  if (code === -60006 || said.includes('-60006')) return { message: "macOS asked for an administrator's name and password, and the request was cancelled.", hint };
  if (code === -60005 || said.includes('-60005')) return { message: "macOS did not accept the administrator's name and password.", hint };
  return { message: said };
}

/**
 * The installer a person downloads by hand for `version` on this machine, or
 * null where there is no single file to point at (deb and rpm are two).
 */
export function manualDownloadUrl({ assetBase, version, platform, arch, env = {} }) {
  if (!SEMVER.test(String(version || '')) || !/^https?:\/\/.+\/$/.test(assetBase || '')) return null;
  const file = {
    darwin: `mac-${arch === 'arm64' ? 'arm64' : 'x64'}.dmg`,
    win32: 'win-x64.exe',
    linux: env.APPIMAGE ? 'linux-x86_64.AppImage' : null,
  }[platform];
  return file ? `${assetBase}v${version}/AGNT-${version}-${file}` : null;
}

/** The generic-provider feed this build follows. */
export function feedUrlFor({ feedBase, version }) {
  if (!/^https?:\/\/.+\/$/.test(feedBase || '')) throw new Error(`agntUpdate.feedBase must be an http(s) URL ending in /: ${feedBase}`);
  return `${feedBase}${channelFor(version)}/`;
}

/**
 * THE PIN. Every file an UpdateInfo names must be an AGNT asset of exactly the
 * announced version, under the configured asset base.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkUpdateInfo(info, { assetBase, currentVersion, rollbackTo }) {
  const version = info?.version;
  const m = SEMVER.exec(String(version || ''));
  if (!m) return { ok: false, reason: `feed version "${version}" is not semver` };
  if (!/^https?:\/\/.+\/$/.test(assetBase || '')) return { ok: false, reason: 'no asset base configured' };
  if (version === currentVersion) return { ok: false, reason: 'feed names the running version' };
  // A prerelease build may only follow prereleases of its own line or the
  // release they lead to; a stable build never takes a prerelease.
  if (channelFor(currentVersion) === 'stable' && m[4]) return { ok: false, reason: `stable build offered prerelease ${version}` };
  if (compareVersions(version, currentVersion) < 0) {
    if (info.rollback !== true) return { ok: false, reason: `feed offers older ${version} without a rollback` };
    if (version !== rollbackTo) return { ok: false, reason: `rollback to ${version} refused: this build rolls back only to ${rollbackTo || 'nothing'}` };
  }

  const prefix = `${assetBase}v${version}/AGNT-${version}-`;
  const urls = [...(info.files || []).map((f) => f?.url), info.path].filter((u) => u !== undefined);
  if (!info.files || info.files.length === 0) return { ok: false, reason: 'feed lists no files' };
  for (const url of urls) {
    if (typeof url !== 'string' || !url.startsWith(prefix)) return { ok: false, reason: `file outside the pin: ${url}` };
    const rest = url.slice(prefix.length);
    if (!/^[A-Za-z0-9._-]+$/.test(rest) || rest.includes('..')) return { ok: false, reason: `unexpected file name: ${url}` };
  }
  return { ok: true };
}

/**
 * Turn the backend's busy report into a decision.
 * @param {object|null} report  GET /api/system/busy body, or null if unreachable
 * @returns {{ ok: true } | { ok: false, reason: 'busy'|'unknown', busy: object }}
 */
export function installVerdict(report, { force = false } = {}) {
  if (force) return { ok: true };
  if (!report) return { ok: false, reason: 'unknown', busy: { unknown: ['backend'] } };
  const total = ['goals', 'chats', 'workflows', 'tools'].reduce((n, k) => n + (Number(report[k]) || 0), 0);
  if (total > 0) return { ok: false, reason: 'busy', busy: report };
  if (Array.isArray(report.unknown) && report.unknown.length) return { ok: false, reason: 'unknown', busy: report };
  return { ok: true };
}

/**
 * The single source of truth for "where is the update at", owned by main and
 * pushed to every renderer, so a reload or a second window sees the same state.
 */
/**
 * Is this a Windows install for all users (under Program Files)? Updating one
 * needs administrator rights, so a standard user gets a Windows permission
 * prompt, and cancelling it leaves AGNT closed until they reopen it (it then
 * reports the update as not installed and offers it again). The banner says
 * so up front rather than let the cancel surprise them.
 */
export function isPerMachineInstall({ platform, execPath, env = {} }) {
  if (platform !== 'win32' || !execPath) return false;
  const exe = String(execPath).toLowerCase().replace(/\//g, '\\');
  return [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']]
    .filter(Boolean)
    .some((dir) => exe.startsWith(String(dir).toLowerCase().replace(/[\\/]+$/, '') + '\\'));
}

/**
 * The version of AGNT installed on disk, which may be newer than the one running: on macOS
 * the app bundle can be replaced (a downloaded DMG dragged over it) while the old copy is
 * still open. Read from the bundle's Info.plist, where electron-builder writes the app
 * version. Null where this cannot be told (other platforms, an unreadable bundle).
 */
export function versionOnDisk({ platform, execPath, fs, path }) {
  if (platform !== 'darwin' || !execPath || !fs || !path) return null;
  try {
    // <bundle>.app/Contents/MacOS/AGNT -> <bundle>.app/Contents/Info.plist
    const plist = fs.readFileSync(path.join(path.dirname(path.dirname(execPath)), 'Info.plist'), 'utf8');
    const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

export function createUpdateState({ version, platform, perMachine = false, needsAdmin = false, onChange = () => {} }) {
  let state = {
    phase: 'idle', // idle | checking | available | downloading | preparing (macOS) | ready | installing | error | disabled
    currentVersion: version,
    platform,
    needsExplicitInstall: needsExplicitInstall(platform) || !!needsAdmin,
    // The system will ask for an administrator when the update installs: an
    // all-users install on Windows, a folder this account cannot change on macOS.
    needsPermission: (platform === 'win32' && !!perMachine) || !!needsAdmin,
    available: null, // { version }
    percent: null,
    error: null, // { message, during, hint? }
    blocked: null, // { reason, busy }
    lastCheckedAt: null,
    installed: null, // { from, to, ok } after a restart
    // The waiting version is already the one on disk (installed by hand while this copy ran):
    // nothing to install, a restart runs it.
    onDisk: null,
  };
  return {
    get: () => ({ ...state }),
    set(patch) {
      state = { ...state, ...patch };
      onChange({ ...state });
      return state;
    },
  };
}

/**
 * Keep an updated AppImage at the path the user launched it from.
 *
 * electron-updater keeps the old file name only when that name carries no
 * version. Ours always does: every AppImage anyone downloads is named
 * AGNT-<version>-linux-x86_64.AppImage. So an update deleted the file the user
 * launched and wrote AGNT-<new>-... beside it, and every desktop shortcut,
 * dock pin and launcher entry pointing at the old path stopped working after
 * the first update (seen in the CI rehearsal).
 *
 * Called from electron-updater's `appimage-filename-updated`, which fires after
 * the new file is in place and BEFORE the updater relaunches `newPath`. The
 * new version is moved back to the user's path, and `newPath` becomes a link to
 * it so that relaunch still works (the AppImage runtime resolves the link, so
 * the app sees its real path and the next update targets it again). Links left
 * by earlier updates are removed. On any failure the updater's own result is
 * kept: a working app at a new name beats a broken one at the old name.
 *
 * @returns {string} where the new version now lives
 */
export function keepAppImagePath({ fs, path, oldPath, newPath, log = () => {} }) {
  if (!fs || !oldPath || !newPath || oldPath === newPath) return newPath;
  try {
    fs.renameSync(newPath, oldPath);
  } catch (err) {
    log(`[update] AppImage stays at ${newPath}: could not move it back (${err?.message || err})`);
    return newPath;
  }
  try {
    fs.symlinkSync(oldPath, newPath);
  } catch (err) {
    // Without the link the updater's relaunch of newPath would find nothing.
    try { fs.renameSync(oldPath, newPath); } catch { /* both failed: newPath is gone either way */ }
    log(`[update] AppImage stays at ${newPath}: could not link it (${err?.message || err})`);
    return newPath;
  }
  const dir = path.dirname(oldPath);
  try {
    for (const name of fs.readdirSync(dir)) {
      const candidate = path.join(dir, name);
      if (candidate === newPath || !/^AGNT-.*\.AppImage$/.test(name)) continue;
      try {
        if (fs.lstatSync(candidate).isSymbolicLink() && path.resolve(dir, fs.readlinkSync(candidate)) === oldPath) fs.unlinkSync(candidate);
      } catch { /* not ours to judge */ }
    }
  } catch { /* an unreadable folder only means old links stay */ }
  log(`[update] AppImage kept at ${oldPath}`);
  return oldPath;
}

/**
 * Record, before a restart, which version we expect to come back as; read it on
 * the next launch to say whether the update actually took.
 */
export function createInstallMarker({ fs, file }) {
  return {
    write(from, to) {
      try { fs.writeFileSync(file, JSON.stringify({ from, to, at: new Date().toISOString() })); } catch { /* best effort */ }
    },
    consume(runningVersion) {
      let rec = null;
      try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
      try { fs.unlinkSync(file); } catch { /* best effort */ }
      if (!rec || !rec.to) return null;
      return { from: rec.from, to: rec.to, ok: rec.to === runningVersion, running: runningVersion };
    },
  };
}

/**
 * Wire electron-updater to main-owned state and the IPC surface.
 *
 * @param {object} deps
 * @param {object} deps.autoUpdater          electron-updater's autoUpdater
 * @param {object} [deps.nativeUpdater]      Electron's own autoUpdater (Squirrel.Mac); macOS only
 * @param {object} deps.ipcMain
 * @param {() => object[]} deps.getWindows   every window to keep in sync
 * @param {boolean} deps.isPackaged
 * @param {string} deps.platform
 * @param {string} deps.version              the running app version
 * @param {object} deps.config               package.json `agntUpdate`: { feedBase, assetBase }
 * @param {object} [deps.env]
 * @param {() => Promise<object|null>} deps.getBusyReport     null when the backend cannot answer
 * @param {(opts: { force: boolean }) => Promise<{ ok: true } | { ok: false, reason: string, busy?: object }>} deps.handoffBackend
 *        ask the backend to prepare (it re-checks busy atomically) and exit cleanly
 * @param {object} [deps.marker]            createInstallMarker(...)
 * @param {object} [deps.fs]                node:fs, for keepAppImagePath (AppImage only)
 * @param {object} [deps.path]              node:path, likewise
 * @param {string} [deps.execPath]          process.execPath, to tell an all-users Windows install
 * @param {(evt: object, channel: string) => boolean} [deps.refuseSender]  true = refuse (team spaces are remote origins)
 * @param {(...a: any[]) => void} [deps.log]
 * @param {(fn: Function) => void} [deps.defer]
 * @param {string} [deps.arch]              process.arch, to name the installer for this machine
 * @param {() => string|null} [deps.readVersionOnDisk]  the version installed on disk (versionOnDisk)
 * @param {(fn: Function, ms: number) => any} [deps.setTimer]    setTimeout
 * @param {(timer: any) => void} [deps.clearTimer]               clearTimeout
 * @returns {{ enabled: boolean, reason?: string, check: Function, refresh: Function, state: object }}
 */
export function initAutoUpdate({
  autoUpdater,
  nativeUpdater = null,
  ipcMain,
  getWindows,
  isPackaged,
  platform,
  version,
  config = {},
  env = {},
  getBusyReport,
  handoffBackend,
  marker = null,
  fs = null,
  path = null,
  execPath = null,
  refuseSender = () => false,
  log = console.log,
  defer = (fn) => setImmediate(fn),
  arch = process.arch,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  readVersionOnDisk = () => null,
}) {
  const support = updateSupport({ isPackaged, platform, env });
  if (support.enabled && platform === 'linux' && env.APPIMAGE && fs && path) {
    autoUpdater.on('appimage-filename-updated', (newPath) => keepAppImagePath({ fs, path, oldPath: env.APPIMAGE, newPath, log }));
  }
  // Every copy of the state the renderer sees carries `enabled`, pushed or
  // pulled. The banner decides "this build updates itself" from that field; a
  // push without it read as "not enabled" and hid the Restart button the moment
  // the download finished. Found in the update rehearsal.
  const withSupport = (s) => ({
    ...s,
    enabled: support.enabled,
    disabledReason: support.reason || null,
    // Offered beside Retry when an update fails, so a failure is never a dead end.
    manualDownloadUrl: manualDownloadUrl({ assetBase: config.assetBase, version: s.available?.version, platform, arch, env }),
  });
  const needsAdmin = support.enabled && macInstallNeedsAdmin({ platform, execPath, fs, path });
  const state = createUpdateState({
    version,
    platform,
    perMachine: isPerMachineInstall({ platform, execPath, env }),
    needsAdmin,
    onChange: (s) => {
      const payload = withSupport(s);
      for (const win of getWindows() || []) {
        if (win && !win.isDestroyed?.() && win.webContents) win.webContents.send('update:state', payload);
      }
    },
  });

  if (marker) {
    const installed = marker.consume(version);
    if (installed) {
      log(`[update] restarted after installing ${installed.to}: now running ${version} (${installed.ok ? 'ok' : 'MISMATCH'})`);
      state.set({ installed });
    }
  }

  /**
   * An update waiting here that is already the version on disk has nothing left to install:
   * the app was replaced while this copy ran. Drop it, so nothing offers to install it again;
   * the next start runs it. True when it was dropped.
   */
  function settleIfOnDisk() {
    const s = state.get();
    const waiting = s.available?.version;
    if (!waiting || !['ready', 'preparing', 'error'].includes(s.phase)) return false;
    let onDisk = null;
    try {
      onDisk = readVersionOnDisk();
    } catch {
      onDisk = null;
    }
    if (onDisk !== waiting) return false;
    log(`[update] ${waiting} is already installed on disk; running ${version} until AGNT restarts`);
    state.set({ phase: 'idle', available: null, percent: null, error: null, blocked: null, onDisk: waiting });
    return true;
  }

  // Handlers are registered unconditionally: the renderer asks regardless, and
  // a missing handler surfaces as an opaque "no handler for channel" rejection.
  ipcMain.handle('update:state', async () => {
    settleIfOnDisk();
    return withSupport(state.get());
  });
  ipcMain.handle('update:check', async (evt) => {
    if (refuseSender(evt, 'update:check')) return { ok: false, reason: 'refused' };
    return check({ userInitiated: true });
  });

  // macOS: an update Squirrel has not staged yet has to be staged before it can
  // be installed (see `preparing` below). Null until the updater is armed.
  let stagingBeforeInstall = null; // { needed(): boolean, begin(request): void }

  ipcMain.handle('update:install', async (evt, opts = {}) => {
    // A team space is someone else's origin; it may read the state, never
    // restart this machine's app.
    if (refuseSender(evt, 'update:install')) return { ok: false, reason: 'refused' };
    if (!support.enabled) return { ok: false, reason: support.reason };
    if (state.get().phase !== 'ready') return { ok: false, reason: 'not-ready' };
    const report = await getBusyReport().catch(() => null);
    const verdict = installVerdict(report, { force: !!opts.force });
    if (!verdict.ok) {
      log(`[update] install refused (${verdict.reason}): ${JSON.stringify(verdict.busy)}`);
      state.set({ blocked: { reason: verdict.reason, busy: verdict.busy } });
      return verdict;
    }
    const request = { force: !!opts.force };
    if (stagingBeforeInstall?.needed()) {
      // Nothing is stopped yet. macOS may ask for an administrator and be told
      // no, and the app has to be whole when that happens.
      stagingBeforeInstall.begin(request);
      return { ok: true };
    }
    return finishInstall(request);
  });

  /** Stop the backend cleanly, then hand over to the installer. */
  async function finishInstall({ force }) {
    const to = state.get().available?.version;
    state.set({ phase: 'installing', blocked: null });
    log(`[update] installing ${to}${force ? ' (forced)' : ''}`);
    try {
      // Hand the backend a clean exit FIRST. On Windows the installer would
      // otherwise taskkill a backend that never ran its shutdown: no journal
      // flush, no workflow teardown, an orphaned workflow helper.
      //
      // The backend re-checks busy itself, atomically with starting its drain,
      // because work can start between the check above and this call. If it
      // refuses, nothing has been stopped and the install is simply postponed.
      const handed = await handoffBackend({ force });
      if (handed && handed.ok === false && handed.reason === 'busy') {
        log(`[update] backend refused to stop (work started meanwhile): ${JSON.stringify(handed.busy)}`);
        state.set({ phase: 'ready', blocked: { reason: 'busy', busy: handed.busy } });
        return { ok: false, reason: 'busy', busy: handed.busy };
      }
    } catch (err) {
      log(`[update] backend handoff failed, installing anyway: ${err?.message || err}`);
    }
    marker?.write(version, to);
    // isSilent=true: the user already chose this by clicking Restart to update.
    // Non-silent, electron-updater IGNORES isForceRunAfter and Windows walks the
    // user through the whole setup wizard (install mode, rescue prompt, Finish)
    // and never reopens AGNT: measured in the update rehearsal. Silent, the
    // installer replaces the files, keeps the existing install mode, answers the
    // file-rescue prompt with its safe default (move the files, /SD IDYES), and
    // relaunches. A per-machine install still raises UAC; that prompt is the OS's.
    // macOS (Squirrel) and AppImage ignore isSilent.
    // isForceRunAfter=true: the user lands back in AGNT, which consumes the marker.
    defer(() => autoUpdater.quitAndInstall(true, true));
    return { ok: true };
  }

  if (!support.enabled) {
    log(`[update] auto-update disabled: ${support.reason}`);
    state.set({ phase: 'disabled' });
    return { enabled: false, reason: support.reason, check: async () => null, refresh: () => false, state };
  }

  const policy = updatePolicy(platform, { needsAdmin });
  if (needsAdmin) log('[update] macOS will ask for an administrator to install updates here; they are prepared only when asked for');
  autoUpdater.autoDownload = policy.autoDownload;
  autoUpdater.autoInstallOnAppQuit = policy.autoInstallOnAppQuit;
  autoUpdater.allowDowngrade = policy.allowDowngrade;
  autoUpdater.allowPrerelease = policy.allowPrerelease;
  autoUpdater.logger = { info: log, warn: log, error: log, debug: () => {} };
  const feedUrl = feedUrlFor({ feedBase: config.feedBase, version });
  autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
  log(`[update] following ${feedUrl}`);

  let userInitiated = false;
  // Settles when the current download has an outcome. check() waits on it, so
  // it is ours to settle: on macOS electron-updater keeps its own promise open
  // until Squirrel has fetched the file, which may be never.
  let downloading = null;
  let releaseDownloadWait = () => {};
  let unsettledDownload = null; // the version electron-updater still holds open, if any

  const markReady = (v) => {
    log(`[update] ${v} ready`);
    state.set({ phase: 'ready', percent: 100, available: { version: v }, error: null });
    settleIfOnDisk();
  };

  // macOS: electron-updater reports "downloaded" when ITS download finishes and
  // only then hands the zip to Squirrel.Mac, which still has to fetch, unpack
  // and verify it. Quitting in between installs nothing: measured in the CI
  // rehearsal on both Apple Silicon and Intel. So on macOS the update is ready
  // only when Squirrel says so, and until then the banner says "preparing".
  //
  // `preparing` is a wait on another program, so it has exactly three ways
  // out: Squirrel staged the update, Squirrel said it could not, or the time
  // ran out. With only the first, a Squirrel failure left the banner on
  // "almost ready" for good, with nothing to click.
  const waitsForSquirrel = platform === 'darwin' && !!nativeUpdater;
  let squirrelStaged = false;
  let stagingClock = null;
  let installWhenStaged = null; // the click waiting on Squirrel, if any: { force }
  const stopStagingClock = () => {
    if (stagingClock === null) return;
    clearTimer(stagingClock);
    stagingClock = null;
  };
  const failStaging = (reason) => {
    const s = state.get();
    if (s.phase !== 'preparing') return;
    stopStagingClock();
    installWhenStaged = null;
    const message = String(reason?.message || reason);
    log(`[update] ${s.available?.version} could not be prepared: ${message}`);
    state.set({ phase: 'error', percent: null, error: { ...stagingFailure(reason), during: 'prepare' } });
    releaseDownloadWait();
  };
  const beginStaging = (v) => {
    log(`[update] ${v} handed to Squirrel; not ready until it is staged`);
    state.set({ phase: 'preparing', percent: 100, available: { version: v }, blocked: null });
    stopStagingClock();
    stagingClock = setTimer(() => {
      stagingClock = null;
      failStaging('macOS did not finish preparing the update.');
    }, STAGING_LIMIT_MS);
    stagingClock?.unref?.();
  };
  /** Ask Squirrel for the file electron-updater is holding out to it. */
  const askSquirrel = (v) => {
    beginStaging(v);
    try {
      nativeUpdater.checkForUpdates();
    } catch (err) {
      failStaging(err);
    }
  };
  if (waitsForSquirrel) {
    stagingBeforeInstall = {
      needed: () => !squirrelStaged,
      begin(request) {
        const v = state.get().available?.version;
        log(`[update] ${v} asked for; preparing it before anything is stopped`);
        installWhenStaged = request;
        askSquirrel(v);
      },
    };
    nativeUpdater.on('update-downloaded', () => {
      squirrelStaged = true;
      stopStagingClock();
      const s = state.get();
      if (installWhenStaged && s.phase === 'preparing') {
        // The person already asked for this update; carry on where they left off.
        const request = installWhenStaged;
        installWhenStaged = null;
        finishInstall(request).catch((err) => {
          const message = String(err?.message || err);
          log(`[update] install failed: ${message}`);
          state.set({ phase: 'error', percent: null, error: { message, during: 'installing' } });
        });
        return;
      }
      // Staged after the time ran out still counts: the update is there.
      if (s.phase === 'preparing' || (s.phase === 'error' && s.error?.during === 'prepare')) markReady(s.available?.version);
    });
    nativeUpdater.on('error', (err) => failStaging(err));
    nativeUpdater.on('update-not-available', () => failStaging('macOS found nothing to install.'));
  }

  autoUpdater.on('checking-for-update', () => state.set({ phase: 'checking', error: null }));

  autoUpdater.on('update-not-available', () => {
    if (state.get().phase === 'checking') state.set({ phase: 'idle', lastCheckedAt: new Date().toISOString() });
  });

  autoUpdater.on('update-available', (info) => {
    const pin = checkUpdateInfo(info, { assetBase: config.assetBase, currentVersion: version, rollbackTo: config.rollbackTo });
    if (!pin.ok) {
      log(`[update] REFUSED ${info?.version}: ${pin.reason}`);
      state.set({ phase: 'error', error: { message: `Update refused: ${pin.reason}`, during: 'verify' } });
      return;
    }
    log(`[update] ${info.version} available${info.rollback === true ? ' (rollback)' : ''}; downloading`);
    state.set({ phase: 'downloading', available: { version: info.version }, percent: 0, lastCheckedAt: new Date().toISOString() });
    if (unsettledDownload !== null && waitsForSquirrel) {
      // electron-updater would answer downloadUpdate() with the promise it is
      // still holding open and report nothing new. The file it downloaded is
      // still on offer to Squirrel, so Squirrel is asked for it again.
      if (unsettledDownload !== info.version) {
        state.set({ phase: 'error', percent: null, error: { message: 'Restart AGNT to finish updating.', during: 'download' } });
        return;
      }
      askSquirrel(info.version);
      return;
    }
    unsettledDownload = info.version;
    downloading = new Promise((resolve) => {
      releaseDownloadWait = resolve;
      autoUpdater
        .downloadUpdate()
        .catch((err) => {
          const message = String(err?.message || err);
          log(`[update] download failed: ${message}`);
          stopStagingClock();
          // A failure already reported for this attempt stands.
          if (state.get().phase !== 'error') state.set({ phase: 'error', percent: null, error: { message, during: 'download' } });
        })
        .finally(() => {
          unsettledDownload = null;
          resolve();
        });
    });
  });

  autoUpdater.on('download-progress', (p) => {
    state.set({ phase: 'downloading', percent: Math.round(p?.percent ?? 0) });
  });

  autoUpdater.on('update-downloaded', (info) => {
    log(`[update] ${info?.version} downloaded`);
    if (waitsForSquirrel && !squirrelStaged && !needsAdmin) {
      beginStaging(info?.version);
      return;
    }
    // Where macOS will ask for an administrator, the update is offered now and
    // prepared when the person asks for it (stagingBeforeInstall).
    if (waitsForSquirrel && !squirrelStaged) log(`[update] ${info?.version} is not prepared until asked for: macOS will want an administrator`);
    markReady(info?.version);
  });

  autoUpdater.on('error', (err) => {
    const message = String(err?.message || err);
    log(`[update] error: ${message}`);
    const s = state.get();
    if (s.phase === 'preparing') {
      // Squirrel's failures arrive here too, relayed by electron-updater.
      failStaging(err);
    } else if (s.phase === 'downloading' || s.phase === 'installing' || userInitiated) {
      // Something the user is waiting on: say so, offer Retry.
      state.set({ phase: 'error', percent: null, error: { message, during: s.phase === 'checking' ? 'check' : s.phase } });
    } else if (s.phase === 'checking') {
      // A background check that failed (offline, feed not published) is not
      // news. Quietly back to idle; the next check retries.
      state.set({ phase: 'idle' });
    }
    userInitiated = false;
  });

  let inFlight = null;
  async function check({ userInitiated: byUser = false } = {}) {
    settleIfOnDisk();
    // A newer AGNT is already on disk: until this copy restarts into it there is nothing to fetch.
    if (state.get().onDisk) return state.get();
    const s = state.get();
    // Nothing to ask while an update is already on its way in.
    if (['downloading', 'preparing', 'ready', 'installing'].includes(s.phase)) return state.get();
    if (inFlight) return inFlight; // dedupe: one check at a time
    userInitiated = byUser;
    inFlight = autoUpdater
      .checkForUpdates()
      .catch(() => null) // surfaced through the 'error' event
      .then(() => downloading)
      .then(() => state.get())
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  return { enabled: true, check, refresh: settleIfOnDisk, state };
}

export default {
  initAutoUpdate, versionOnDisk, updatePolicy, updateSupport, needsExplicitInstall, macInstallNeedsAdmin, stagingFailure, manualDownloadUrl, channelFor, feedUrlFor,
  checkUpdateInfo, installVerdict, createUpdateState, createInstallMarker,
};
