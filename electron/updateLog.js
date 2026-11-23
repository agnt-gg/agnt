/**
 * The self-updater's log, kept in a file as well as the console, so what an update did on a
 * machine can be read afterwards (the console of a packaged app goes nowhere).
 *
 * One line per call: an ISO timestamp, then the parts. Past `maxBytes` the file moves to
 * `<file>.1` (replacing an older one) and a new file starts. Writing never throws: a full disk
 * or an unwritable folder costs the log line, never the update.
 */
export function createUpdateLog({ fs, path, file, maxBytes = 1024 * 1024, echo = () => {}, now = () => new Date() }) {
  let folderMade = false;
  const text = (part) => {
    if (typeof part === 'string') return part;
    if (part instanceof Error) return part.message;
    try {
      return JSON.stringify(part);
    } catch {
      return String(part);
    }
  };
  return function log(...parts) {
    echo(...parts);
    try {
      if (!folderMade) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        folderMade = true;
      }
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        size = 0; // not written yet
      }
      if (size > maxBytes) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${now().toISOString()} ${parts.map(text).join(' ')}\n`);
    } catch {
      /* the log is best effort */
    }
  };
}
