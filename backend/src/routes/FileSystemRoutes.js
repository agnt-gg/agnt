import express from 'express';
import fs from 'fs/promises';
import { open as fsOpen } from 'fs/promises';
import path from 'path';
import multer from 'multer';
import { authenticateToken } from './Middleware.js';
import { requireAuthMedia } from '../utils/authGuard.js';
import { prepareWrite } from '../utils/lineEndings.js';
import { describeUnsafeRoot } from '../utils/shared/installDirGuard.js';
import { resolveManifestFile } from '../services/artifactBundles/manifest.js';
import { preparePortableBundle, readPreparedFile } from '../services/artifactBundles/portableBundle.js';
import {
  defaultRootFor,
  getWorkspaceRoot,
  saveWorkspaceRoot,
  ensureWorkspaceRoot,
  warnIfWorkspaceUnsafe,
} from '../utils/workspaceRoot.js';

const router = express.Router();

// Multer for OS drag-and-drop uploads into the workspace. Memory storage so we
// control the filename/dest ourselves (path traversal + collision handling).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// Hard cap for the GET /file *text* preview. Files above this are reported as
// `{ noPreview: true, reason: 'too_large' }` so the frontend can short-circuit
// instead of allocating a huge UTF-8 string in the Node process and shipping
// it to the client (which freezes the editor and can OOM the backend).
//
// IMPORTANT: this cap only applies to the text-into-editor path. Streamed
// previews (images, video, audio, PDF, etc.) go through `/api/local-file/`
// with HTTP Range support and are NOT subject to this limit — a 100 MB .mp4
// previews fine because it streams chunk-by-chunk into a <video> element.
const MAX_PREVIEW_BYTES = 25 * 1024 * 1024;
// First chunk size used to sniff whether a file is binary. Looking for a NUL
// byte in the first ~8 KB is the same heuristic git/grep/file(1) use.
const BINARY_SNIFF_BYTES = 8192;

async function isBinaryFile(absPath) {
  let handle;
  try {
    handle = await fsOpen(absPath, 'r');
    const buf = Buffer.alloc(BINARY_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, BINARY_SNIFF_BYTES, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    // If we can't sniff, fall through and let the caller try a normal read.
    return false;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/**
 * Resolve a user-supplied path.
 *
 * - Absolute paths are allowed anywhere on the filesystem (intentional —
 *   the editor can browse outside the configured workspace).
 * - Relative paths are resolved against the workspace root and must stay
 *   inside it (path traversal protection).
 *
 * Uses path.relative for the containment check so prefix collisions
 * (`C:\foo` vs `C:\foobar`) and Windows case differences are handled correctly.
 */
function validatePath(inputPath, workspaceRoot) {
  if (inputPath && path.isAbsolute(inputPath)) {
    return path.resolve(inputPath);
  }
  const resolved = path.resolve(workspaceRoot, inputPath || '');
  const rel = path.relative(workspaceRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path traversal not allowed');
  }
  return resolved;
}

// Boot-time warning for workspaces the updater would delete. Lives in
// utils/workspaceRoot.js; invoked here because this module is loaded once
// per process, which makes it the natural once-per-boot hook.
warnIfWorkspaceUnsafe();

// GET /api/filesystem/settings
// Returns current workspace root and default
router.get('/settings', authenticateToken, async (req, res) => {
  try {
    // Per account: each signed-in user has their own workspace folder.
    const workspaceRoot = await getWorkspaceRoot(req.user?.id);
    res.json({
      workspaceRoot,
      defaultRoot: await defaultRootFor(req.user?.id),
      // null when safe; the UI shows a banner when it isn't.
      unsafeRoot: describeUnsafeRoot(workspaceRoot),
    });
  } catch (error) {
    console.error('FileSystem settings error:', error);
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/filesystem/settings  { workspaceRoot }
// Update workspace root directory
router.put('/settings', authenticateToken, async (req, res) => {
  try {
    const { workspaceRoot } = req.body;
    if (!workspaceRoot) return res.status(400).json({ error: 'workspaceRoot is required' });

    const resolved = path.resolve(workspaceRoot);

    // Refuse BEFORE mkdir. Creating the folder first is what made the original
    // failure look survivable: the user saw a real, empty directory appear and
    // reasonably concluded their files had been erased from it, when in fact
    // this call had just created it. Validate, then create.
    const unsafe = describeUnsafeRoot(resolved);
    if (unsafe) {
      return res.status(400).json({ error: unsafe.message, ...unsafe });
    }

    // Verify the directory exists or can be created
    await fs.mkdir(resolved, { recursive: true });

    await saveWorkspaceRoot(resolved, req.user?.id);
    res.json({ success: true, workspaceRoot: resolved });
  } catch (error) {
    console.error('FileSystem settings update error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/filesystem/tree?dir=<relPath>
// Returns directory listing for the given relative path (default: root)
router.get('/tree', authenticateToken, async (req, res) => {
  try {
    const root = await ensureWorkspaceRoot(req.user?.id);
    const relDir = req.query.dir || '';
    const absDir = validatePath(relDir, root);

    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') {
        // The workspace root itself can legitimately be absent: when it sits
        // inside the install directory, ensureWorkspaceRoot deliberately does
        // NOT re-create it after an update erased it (doing so is what made
        // that data loss look like corruption). An empty listing plus a flag
        // is the truthful answer; the banner from /settings explains why.
        return res.json({ items: [], root: relDir || '/', missingRoot: true });
      }
      throw err;
    }
    const items = entries
      .filter((e) => !e.name.startsWith('.'))
      .map((e) => ({
        name: e.name,
        type: e.isDirectory() ? 'directory' : 'file',
        path: path.join(relDir, e.name).replace(/\\/g, '/'),
      }))
      .sort((a, b) => {
        // Directories first, then alphabetical
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    // ?details=1 adds size and modified time (the Files grid shows both). Opt
    // in, so the plain tree listing never pays a stat per entry. A file that
    // vanishes between readdir and stat keeps its entry, without details.
    if (req.query.details === '1') {
      await Promise.all(
        items.map(async (item) => {
          try {
            const stat = await fs.stat(path.join(absDir, item.name));
            item.modifiedAt = stat.mtimeMs;
            if (item.type === 'file') item.size = stat.size;
          } catch {
            /* raced a delete: listed without details */
          }
        }),
      );
    }

    res.json({ items, root: relDir || '/' });
  } catch (error) {
    console.error('FileSystem tree error:', error);
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

// Dirs we never descend into during recursive search. These are cheap wins:
// they're large, rarely what the user is looking for, and skipping them keeps
// a search across a big workspace responsive.
const SEARCH_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', '.turbo', '.venv', 'venv', '__pycache__', '.pytest_cache']);
const SEARCH_MAX_RESULTS = 200;
const SEARCH_MAX_ENTRIES = 20000;

// GET /api/filesystem/search?q=<query>&dir=<relPath>
// Recursively searches file/directory names under `dir` (default: workspace
// root). Case-insensitive substring match on the name. Returns up to
// SEARCH_MAX_RESULTS matches with a truncated flag when we hit either the
// result cap or the entry-scan cap (safety valve for pathological workspaces).
router.get('/search', authenticateToken, async (req, res) => {
  try {
    const root = await ensureWorkspaceRoot(req.user?.id);
    const q = (req.query.q || '').trim();
    if (!q) return res.json({ items: [], truncated: false });

    const relDir = req.query.dir || '';
    const absDir = validatePath(relDir, root);

    const needle = q.toLowerCase();
    const items = [];
    let entriesScanned = 0;
    let truncated = false;

    const walk = async (currentAbs, currentRel) => {
      if (items.length >= SEARCH_MAX_RESULTS || entriesScanned >= SEARCH_MAX_ENTRIES) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = await fs.readdir(currentAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (items.length >= SEARCH_MAX_RESULTS || entriesScanned >= SEARCH_MAX_ENTRIES) {
          truncated = true;
          return;
        }
        if (e.name.startsWith('.')) continue;
        if (e.isDirectory() && SEARCH_SKIP_DIRS.has(e.name)) continue;

        entriesScanned++;
        const relPath = (currentRel ? `${currentRel}/${e.name}` : e.name).replace(/\\/g, '/');

        if (e.name.toLowerCase().includes(needle)) {
          items.push({
            name: e.name,
            type: e.isDirectory() ? 'directory' : 'file',
            path: relPath,
          });
        }

        if (e.isDirectory()) {
          await walk(path.join(currentAbs, e.name), relPath);
        }
      }
    };

    await walk(absDir, relDir);

    // Directories first, then alpha — matches how /tree sorts.
    items.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    res.json({ items, truncated, scope: relDir || '/' });
  } catch (error) {
    console.error('FileSystem search error:', error);
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

// GET /api/filesystem/file?path=<relPath>
// Returns file content. Guards against opening huge or binary files: if the
// file is over MAX_PREVIEW_BYTES or contains NUL bytes in its first chunk,
// responds with `{ noPreview: true, reason, size }` (HTTP 200) so the frontend
// can show a "No preview available" placeholder without ever loading the bytes.
router.get('/file', authenticateToken, async (req, res) => {
  try {
    const root = await getWorkspaceRoot(req.user?.id);
    const relPath = req.query.path;
    if (!relPath) return res.status(400).json({ error: 'path is required' });

    const absPath = validatePath(relPath, root);

    // Stat first so we can short-circuit on size before allocating any buffer.
    const stat = await fs.stat(absPath);
    if (stat.isDirectory()) {
      return res.status(400).json({ error: 'path is a directory' });
    }
    if (stat.size > MAX_PREVIEW_BYTES) {
      return res.json({
        path: relPath,
        noPreview: true,
        reason: 'too_large',
        size: stat.size,
      });
    }

    // Cheap binary sniff (NUL byte in first 8 KB). Catches .exe/.dll/.zip/etc.
    // that don't have a known extension we already special-case in the UI.
    if (await isBinaryFile(absPath)) {
      return res.json({
        path: relPath,
        noPreview: true,
        reason: 'binary',
        size: stat.size,
      });
    }

    const content = await fs.readFile(absPath, 'utf-8');
    res.json({ content, path: relPath, size: stat.size });
  } catch (error) {
    console.error('FileSystem read error:', error);
    if (error.code === 'ENOENT') return res.status(404).json({ error: 'File not found' });
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

// POST /api/filesystem/file  { path, content }
// Write/create a file
router.post('/file', authenticateToken, async (req, res) => {
  try {
    const root = await getWorkspaceRoot(req.user?.id);
    const { path: relPath, content } = req.body;
    if (!relPath) return res.status(400).json({ error: 'path is required' });

    const absPath = validatePath(relPath, root);

    // Ensure parent directory exists
    await fs.mkdir(path.dirname(absPath), { recursive: true });

    // The file explorer round-trips content through a browser textarea, which
    // normalizes to LF on the way in. Writing that back verbatim silently
    // restyled every line of a CRLF file on save.
    const prepared = await prepareWrite(absPath, content || '');
    await fs.writeFile(absPath, prepared.content, 'utf-8');

    res.json({ success: true, path: relPath, lineEndings: prepared.action });
  } catch (error) {
    console.error('FileSystem write error:', error);
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

// POST /api/filesystem/upload  (multipart)  fields: dir, files[]
// OS drag-and-drop uploads. Files land inside `dir` (relative to workspace
// root; empty string = root). Collisions get " (n)" suffixed before the ext.
router.post('/upload', authenticateToken, upload.array('files'), async (req, res) => {
  try {
    const root = await getWorkspaceRoot(req.user?.id);
    const dir = typeof req.body.dir === 'string' ? req.body.dir : '';
    const files = req.files || [];
    if (files.length === 0) return res.status(400).json({ error: 'no files uploaded' });

    const absDir = validatePath(dir, root);
    // If a file already exists at the target path, refuse — the caller meant a directory.
    try {
      const stat = await fs.stat(absDir);
      if (!stat.isDirectory()) return res.status(400).json({ error: 'target is not a directory' });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    await fs.mkdir(absDir, { recursive: true });

    const uploaded = [];
    for (const file of files) {
      // Sanitize: strip any directory components and leading dots so
      // "..\evil.txt" or ".htaccess" can't escape or hide.
      const rawName = file.originalname || 'file';
      let safeName = path.basename(rawName).replace(/^\.+/, '') || 'file';
      const ext = path.extname(safeName);
      const stem = ext ? safeName.slice(0, -ext.length) : safeName;

      let finalName = safeName;
      let n = 1;
      // Loop until we find a free name. Bounded by n<10000 as a sanity guard.
      // eslint-disable-next-line no-constant-condition
      while (n < 10000) {
        try {
          await fs.access(path.join(absDir, finalName));
          finalName = `${stem} (${n})${ext}`;
          n += 1;
        } catch {
          break;
        }
      }

      await fs.writeFile(path.join(absDir, finalName), file.buffer);
      const rel = path.relative(root, path.join(absDir, finalName)).split(path.sep).join('/');
      uploaded.push({ path: rel, size: file.size });
    }

    res.json({ success: true, uploaded });
  } catch (error) {
    console.error('FileSystem upload error:', error);
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

// POST /api/filesystem/mkdir  { path }
// Create a directory
router.post('/mkdir', authenticateToken, async (req, res) => {
  try {
    const root = await getWorkspaceRoot(req.user?.id);
    const { path: relPath } = req.body;
    if (!relPath) return res.status(400).json({ error: 'path is required' });

    const absPath = validatePath(relPath, root);
    await fs.mkdir(absPath, { recursive: true });

    res.json({ success: true, path: relPath });
  } catch (error) {
    console.error('FileSystem mkdir error:', error);
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

// POST /api/filesystem/rename  { oldPath, newPath }
// Rename or move a file/directory
router.post('/rename', authenticateToken, async (req, res) => {
  try {
    const root = await getWorkspaceRoot(req.user?.id);
    const { oldPath, newPath } = req.body;
    if (!oldPath || !newPath) return res.status(400).json({ error: 'oldPath and newPath are required' });

    const absOld = validatePath(oldPath, root);
    const absNew = validatePath(newPath, root);

    // Ensure parent directory of destination exists
    await fs.mkdir(path.dirname(absNew), { recursive: true });
    await fs.rename(absOld, absNew);

    res.json({ success: true, oldPath, newPath });
  } catch (error) {
    console.error('FileSystem rename error:', error);
    if (error.code === 'ENOENT') return res.status(404).json({ error: 'Source not found' });
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

// Prepare an owner-bound upload snapshot: the entry plus everything it
// references (and runtime-name patterns), with local URLs rewritten. Folders
// travel whole only when listed in includeDirs. Chat HTML and editor overrides
// go through the same path as disk entries.
router.post('/publish-manifest', authenticateToken, async (req, res) => {
  try {
    const workspaceRoot = await getWorkspaceRoot(req.user?.id);
    const manifest = await preparePortableBundle({
      workspaceRoot, ownerId: req.user.id,
      entryPath: req.body?.entryPath, rootPath: req.body?.rootPath,
      html: req.body?.html, baseDir: req.body?.baseDir, overrides: req.body?.overrides ?? [],
      includeDirs: req.body?.includeDirs ?? [],
    });
    res.json(manifest);
  } catch (error) {
    console.error('[ArtifactBundles] Manifest failed:', error);
    res.status(/required|Unsafe|exceeds|escapes|missing|excluded|cannot include|not declared|not a regular|includeDirs|Refusing/.test(error.message) || error.code === 'ENOENT' ? 400 : 500).json({ error: error.message });
  }
});

// GET /api/filesystem/publish-file?rootPath=&path=
// Streams one manifest file. Re-stat metadata lets the publisher detect a file
// that changed after preflight instead of uploading bytes under a stale hash.
router.get('/publish-file', authenticateToken, async (req, res) => {
  try {
    const workspaceRoot = await getWorkspaceRoot(req.user?.id);
    if (req.query.preparationId) {
      const bytes = await readPreparedFile(req.query.preparationId, req.query.path, req.user.id);
      return res.type('application/octet-stream').send(bytes);
    }
    const absolutePath = resolveManifestFile(workspaceRoot, req.query.rootPath || '', req.query.path);
    const stat = await fs.stat(absolutePath);
    if (!stat.isFile()) return res.status(400).json({ error: 'path is not a file' });
    const expectedSize = Number(req.query.expectedSize);
    const expectedModifiedMs = Number(req.query.expectedModifiedMs);
    if (stat.size !== expectedSize || Math.trunc(stat.mtimeMs) !== expectedModifiedMs) {
      return res.status(409).json({ error: `${req.query.path} changed after preflight; review and retry` });
    }
    res.sendFile(absolutePath);
  } catch (error) {
    if (error.code === 'ENOENT') return res.status(404).json({ error: 'File not found' });
    res.status(/preparation|changed after preflight/.test(error.message) ? 409 : /Unsafe|escapes|required|not declared/.test(error.message) ? 400 : 500).json({ error: error.message });
  }
});

// GET /api/filesystem/raw?path=<relPath>
// Serve a file with its native content-type (images, videos, etc.)
//
// requireAuthMedia, NOT authenticateToken: this URL is consumed by <img>,
// <video>, <audio> and <iframe> in the Artifacts preview, and a browser cannot
// put an Authorization header on a subresource load. The header-only guard
// made every one of those previews 401. See utils/mediaRoutes.js.
//
// Accepting the media cookie here is safe: validatePath below confines the
// request to the workspace root and rejects traversal, so this route is
// strictly narrower than /api/local-file, which already accepts that cookie
// for any absolute path.
router.get('/raw', requireAuthMedia, async (req, res) => {
  try {
    const root = await getWorkspaceRoot(req.user?.id);
    const relPath = req.query.path;
    if (!relPath) return res.status(400).json({ error: 'path is required' });

    const absPath = validatePath(relPath, root);

    // Verify the file exists
    await fs.stat(absPath);

    // Use express sendFile for proper content-type detection and streaming
    const resolvedPath = path.resolve(absPath);
    res.sendFile(resolvedPath);
  } catch (error) {
    console.error('FileSystem raw read error:', error);
    if (error.code === 'ENOENT') return res.status(404).json({ error: 'File not found' });
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

// DELETE /api/filesystem/file?path=<relPath>
// Delete a file or empty directory
router.delete('/file', authenticateToken, async (req, res) => {
  try {
    const root = await getWorkspaceRoot(req.user?.id);
    const relPath = req.query.path;
    if (!relPath) return res.status(400).json({ error: 'path is required' });

    const absPath = validatePath(relPath, root);
    const stat = await fs.stat(absPath);

    if (stat.isDirectory()) {
      await fs.rm(absPath, { recursive: true });
    } else {
      await fs.unlink(absPath);
    }

    res.json({ success: true, path: relPath });
  } catch (error) {
    console.error('FileSystem delete error:', error);
    if (error.code === 'ENOENT') return res.status(404).json({ error: 'File not found' });
    res.status(error.message === 'Path traversal not allowed' ? 403 : 500).json({ error: error.message });
  }
});

export default router;
