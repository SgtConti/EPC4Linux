// Windows `path.join` / `path.basename` for the sandboxed preload of the Windows build (posix-path.ts is the
// Linux counterpart). The renderer builds paths under userData with window.nodeApi.pathJoin
// (pathJoin(userDataPath, "ImageCache", model, "normal.png"), the profile import's temporary copy) and derives
// profile names from picked files with getBaseName (02 §2.1), on Windows paths such as C:\Users\u\AppData\Roaming\…
// Semantics follow node:path.win32 for drive-letter, UNC and relative paths (verified against it in
// test/unit/main/helpers.test.ts); device namespaces (\\?\, \\.\) are not something the renderer builds.

const isSep = (c: string | undefined) => c === '\\' || c === '/';

/** The root of a path: "C:\", "C:" (drive-relative), "\\server\share\", "\" or "" (relative). */
function splitRoot(path: string): { root: string; rest: string } {
  if (path.length >= 2 && /[A-Za-z]/.test(path[0]) && path[1] === ':') {
    return isSep(path[2]) ? { root: `${path.slice(0, 2)}\\`, rest: path.slice(3) } : { root: path.slice(0, 2), rest: path.slice(2) };
  }
  if (isSep(path[0]) && isSep(path[1]) && !isSep(path[2])) {
    const m = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)([\\/]+|$)/.exec(path);
    if (m) return { root: `\\\\${m[1]}\\${m[2]}\\`, rest: path.slice(m[0].length) };
  }
  if (isSep(path[0])) return { root: '\\', rest: path.replace(/^[\\/]+/, '') };
  return { root: '', rest: path };
}

export function normalize(path: string): string {
  if (path.length === 0) return '.';
  const { root, rest } = splitRoot(path);
  const absolute = root.endsWith('\\');
  const out: string[] = [];
  for (const seg of rest.split(/[\\/]+/)) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(seg);
  }
  let body = out.join('\\');
  if (body.length > 0 && isSep(path[path.length - 1])) body += '\\';
  if (body.length === 0 && root === '') return '.';
  return root + body;
}

export function join(...parts: string[]): string {
  for (const p of parts) {
    if (typeof p !== 'string') throw new TypeError(`The "path" argument must be of type string. Received ${typeof p}`);
  }
  const kept = parts.filter((p) => p.length > 0);
  if (kept.length === 0) return '.';
  let joined = kept.join('\\');
  // node: a first part that is not itself a UNC root ("\\server") must not turn the result into one ("\\" + "x").
  if (!(isSep(kept[0][0]) && isSep(kept[0][1]) && kept[0].length > 2 && !isSep(kept[0][2]))) joined = joined.replace(/^[\\/]{2,}/, '\\');
  return normalize(joined);
}

export function basename(path: string, ext?: string): string {
  if (typeof path !== 'string') throw new TypeError(`The "path" argument must be of type string. Received ${typeof path}`);
  if (typeof ext === 'string' && ext.length > 0 && ext === path) return '';
  let start = 0;
  if (path.length >= 2 && /[A-Za-z]/.test(path[0]) && path[1] === ':') start = 2;
  let end = path.length;
  while (end > start && isSep(path[end - 1])) end--;
  let cut = end - 1;
  while (cut >= start && !isSep(path[cut])) cut--;
  const base = path.slice(cut + 1, end);
  if (typeof ext === 'string' && ext.length > 0 && base !== ext && base.endsWith(ext)) return base.slice(0, base.length - ext.length);
  return base;
}
