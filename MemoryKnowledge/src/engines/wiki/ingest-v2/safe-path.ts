/**
 * safe-path.ts — 落盘路径的边界校验。
 *
 * ingest 的落盘路径由 LLM 输出间接推导（FILE 块 path + frontmatter type），
 * 推导链上任何一环出错都可能产出逃出项目目录的相对路径。这里提供最后一道
 * 与推导逻辑无关的卡口：只认「解析成绝对路径后仍在 root 内」。
 */

import { resolve, sep, relative } from "node:path";
import { lstatSync, realpathSync } from "node:fs";

/**
 * candidate 解析后是否仍落在 root 之内（root 自身算在内）。
 *
 * 比较前双方都过 resolve，因此 `..`、`.`、重复分隔符都已折叠；
 * 前缀比较额外带上分隔符，避免 `/data/proj-evil` 被判为在 `/data/proj` 内。
 */
export function isInsideRoot(root: string, candidate: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + sep);
}

/** Public content capability: only real wiki/ or raw/sources/ files, no links. */
export function resolveWikiContentPath(projectPath: string, key: string, allowMissing = false): string | null {
  if (!key || /[\\\u0000-\u001f\u007f:%]/.test(key) || key.startsWith("/")) return null;
  const parts = key.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) return null;
  if (parts.includes("_provenance")) return null;
  if (!(parts[0] === "wiki" && parts.length > 1)
      && !(parts[0] === "raw" && parts[1] === "sources" && parts.length > 2)) return null;
  let root: string;
  try { root = realpathSync(projectPath); } catch { return null; }
  const file = resolve(root, ...parts);
  if (!isInsideRoot(root, file) || file === root) return null;
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = resolve(current, parts[i]);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return null;
      if (i < parts.length - 1 && !stat.isDirectory()) return null;
      if (i === parts.length - 1 && !stat.isFile()) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !allowMissing) return null;
      return file;
    }
  }
  return relative(root, realpathSync(file)).split(sep).includes("..") ? null : file;
}
