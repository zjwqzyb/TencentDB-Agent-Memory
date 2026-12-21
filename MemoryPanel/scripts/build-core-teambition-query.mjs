#!/usr/bin/env node
/**
 * 把 MemoryCore 的 Teambition 只读查询服务打包进 Panel 构建产物。
 *
 * 产物固定为 dist/panel/teambition/core-query/index.js，与编译后的
 * dist/panel/teambition/query-loader.js 相邻，供它在 /dist/ 运行时动态加载。
 *
 * 源码目录按以下顺序解析：
 *   1. TB_CORE_SOURCE_DIR（指向 MemoryCore/src/task-source）
 *   2. <MemoryPanel>/core-teambition-query（组合镜像 build.sh 放进 context 的副本）
 *   3. <MemoryPanel>/../MemoryCore/src/task-source（仓库内默认布局）
 *
 * 运行：npm run build（tsc 之后执行）
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOG_PREFIX = '[build:core-teambition-query]';
const PANEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_FILE = path.join(PANEL_ROOT, 'dist', 'panel', 'teambition', 'core-query', 'index.js');
const ENTRY_RELATIVE_PATH = path.join('teambition', 'index.ts');

function resolveCoreTaskSourceDir() {
  const candidates = [
    process.env.TB_CORE_SOURCE_DIR,
    path.join(PANEL_ROOT, 'core-teambition-query'),
    path.join(PANEL_ROOT, '..', 'MemoryCore', 'src', 'task-source'),
  ].filter(Boolean);

  return candidates.find((candidate) => existsSync(path.join(candidate, ENTRY_RELATIVE_PATH)));
}

const coreTaskSourceDir = resolveCoreTaskSourceDir();
if (!coreTaskSourceDir) {
  console.error(`${LOG_PREFIX} 找不到 ${ENTRY_RELATIVE_PATH}`);
  console.error('  仓库内构建需要 ../MemoryCore/src/task-source；');
  console.error('  组合镜像构建由 build.sh 提供 core-teambition-query/；');
  console.error('  也可用 TB_CORE_SOURCE_DIR 直接指定 task-source 目录。');
  process.exit(1);
}

let esbuild;
try {
  esbuild = await import('esbuild');
} catch (error) {
  console.error(`${LOG_PREFIX} 无法加载 esbuild（随 tsx / vitest 安装），请先在 MemoryPanel 执行 npm install。`);
  throw error;
}

await esbuild.build({
  absWorkingDir: PANEL_ROOT,
  entryPoints: [path.join(coreTaskSourceDir, ENTRY_RELATIVE_PATH)],
  outfile: OUTPUT_FILE,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node22'],
  // 源码里目前只有相对导入；今后若引入 npm 包，保持外置，避免把依赖副本打进产物。
  packages: 'external',
  charset: 'utf8',
  sourcemap: true,
  legalComments: 'none',
  banner: { js: '// 由 MemoryPanel/scripts/build-core-teambition-query.mjs 生成，请勿手工编辑。' },
  logLevel: 'warning',
});

const generated = await import(pathToFileURL(OUTPUT_FILE).href);
if (typeof generated.createUserTbQueryService !== 'function') {
  console.error(`${LOG_PREFIX} 产物缺少 createUserTbQueryService 导出：${OUTPUT_FILE}`);
  process.exit(1);
}

console.log(`${LOG_PREFIX} ${path.relative(PANEL_ROOT, OUTPUT_FILE)} ← ${path.relative(PANEL_ROOT, coreTaskSourceDir)}`);
