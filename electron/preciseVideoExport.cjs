// electron/preciseVideoExport.cjs
// 「精确录制」的主进程侧：探测完整版 ffmpeg、给渲染层提供可执行文件路径、
// 把慢速采集的视频与原始音源合成为 1× 速 H.264 MP4。
//
// 应用自带的 ffmpeg 是音频裁剪版（BUILD-INFO：--disable-muxers 只留 flac/wav/null），
// 编不了视频；所以这里按 mod 导出同款优先级找完整版（env > 仓库/资源目录 > 常见安装位 >
// PATH），并在启动时用 `-encoders` 里有没有 libx264 做一次可用性判定。

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

// electron/preciseVideoExport.cjs

const PROBE_TIMEOUT_MS = 8000;

/** 探测顺序里的固定候选（用户自己装的完整版）。 */
const commonCandidateDirs = () => {
  const dirs = [];
  const home = os.homedir();
  if (process.platform === 'win32') {
    dirs.push(
      path.join(home, 'AppData', 'Local', 'Programs', 'ffmpeg', 'bin'),
      'C:\\ffmpeg\\bin',
      'D:\\ffmpeg\\bin',
      'F:\\ffmpeg\\bin',
    );
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', '/usr/bin');
  }
  return dirs.map(dir => path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'));
};

/**
 * 浅层扫描常见根目录（深度 ≤ 3，限时）：用户常把 ffmpeg 解压到 F:\APP\ffmpeg-xxx\...\bin
 * 这种位置，固定候选盖不全。只找名字带 ffmpeg 的目录，避免遍历整个盘。
 */
const scanForFfmpegCandidates = async (deadlineMs) => {
  if (process.platform !== 'win32') return [];
  const roots = ['C:\\', 'D:\\', 'F:\\'];
  const results = [];
  const isExpired = () => Date.now() > deadlineMs;
  const walk = async (dir, depth) => {
    if (depth > 3 || isExpired() || results.length > 0) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (isExpired() || results.length > 0) return;
      if (!entry.isDirectory()) continue;
      // 只进名字带 ffmpeg 的目录（或作为搜索起点的根的第一层）。
      if (depth > 0 && !/ffmpeg/i.test(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (/^(bin)$/i.test(entry.name)) {
        const candidate = path.join(child, 'ffmpeg.exe');
        if (await isExecutableFile(candidate)) {
          results.push(candidate);
          return;
        }
        continue;
      }
      await walk(child, depth + 1);
    }
  };
  for (const root of roots) {
    if (isExpired() || results.length > 0) break;
    await walk(root, 0);
  }
  return results;
};

/** F:\APP 这类「应用杂项目录」单独走一遍：Folia 自己也装在这里，是最可能出现完整版的位置。 */
const scanAppDirsForFfmpeg = async (deadlineMs) => {
  if (process.platform !== 'win32') return [];
  const roots = ['C:\\APP', 'C:\\Apps', 'D:\\APP', 'D:\\Apps', 'F:\\APP', 'F:\\Apps'];
  const results = [];
  const isExpired = () => Date.now() > deadlineMs;
  for (const root of roots) {
    if (isExpired() || results.length > 0) break;
    let entries;
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (isExpired() || results.length > 0) break;
      if (!entry.isDirectory() || !/ffmpeg/i.test(entry.name)) continue;
      // ffmpeg-xxx\bin\ffmpeg.exe 或再深一层（release 包裹）。
      const direct = path.join(root, entry.name, 'bin', 'ffmpeg.exe');
      if (await isExecutableFile(direct)) {
        results.push(direct);
        break;
      }
      try {
        const inner = await fsp.readdir(path.join(root, entry.name), { withFileTypes: true });
        for (const item of inner) {
          if (!item.isDirectory()) continue;
          const nested = path.join(root, entry.name, item.name, 'bin', 'ffmpeg.exe');
          if (await isExecutableFile(nested)) {
            results.push(nested);
            break;
          }
        }
      } catch {
        // 目录读不了就跳过。
      }
    }
  }
  return results;
};

const isExecutableFile = async (candidate) => {
  try {
    const stat = await fsp.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
};

/** 运行 `ffmpeg -encoders`，判断是否带 libx264（完整版标志）。 */
const probeFullBuild = (ffmpegPath) => new Promise((resolve) => {
  execFile(ffmpegPath, ['-hide_banner', '-encoders'], { timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
    if (error || !stdout) {
      resolve(false);
      return;
    }
    resolve(/libx264/.test(stdout));
  });
});

/**
 * 探测完整版 ffmpeg。options.envPath 让调用方读 FOLIA_PRECISE_FFMPEG_PATH；
 * options.extraCandidates 用来补充用户设置里配置的路径。
 */
const resolvePreciseFfmpeg = async ({ envPath, extraCandidates = [] }) => {
  const candidates = [];
  if (envPath && path.isAbsolute(envPath)) candidates.push(envPath);
  for (const candidate of extraCandidates) {
    if (candidate && path.isAbsolute(candidate)) candidates.push(candidate);
  }
  candidates.push(...commonCandidateDirs());

  for (const candidate of candidates) {
    if (!(await isExecutableFile(candidate))) continue;
    if (await probeFullBuild(candidate)) {
      return { available: true, path: candidate };
    }
  }
  // 固定候选没有就先扫应用杂项目录（F:\APP 这种），再浅层扫盘根；各限时，找到即停。
  const appDirHits = await scanAppDirsForFfmpeg(Date.now() + 2000);
  for (const candidate of appDirHits) {
    if (await probeFullBuild(candidate)) {
      return { available: true, path: candidate };
    }
  }
  const scanned = await scanForFfmpegCandidates(Date.now() + 4000);
  for (const candidate of scanned) {
    if (await probeFullBuild(candidate)) {
      return { available: true, path: candidate };
    }
  }
  return { available: false, path: null };
};

/** 慢速视频 + 原始音源 → 1× 速 MP4。args 由渲染层的 planner 生成（同一套纯函数有单测）。 */
const runPreciseCompose = ({ ffmpegPath, args, onStderr, signal }) => new Promise((resolve, reject) => {
  const child = spawn(ffmpegPath, args, { windowsHide: true });
  let stderrTail = '';
  const appendBounded = (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
  };
  const abort = () => {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  };
  signal?.addEventListener('abort', abort, { once: true });
  child.stderr?.on('data', appendBounded);
  child.once('error', (error) => {
    signal?.removeEventListener('abort', abort);
    reject(error);
  });
  child.once('close', (code) => {
    signal?.removeEventListener('abort', abort);
    if (code === 0) resolve({ ok: true });
    else {
      const error = new Error(stderrTail.trim() || `ffmpeg exited with code ${code}`);
      error.code = 'PRECISE_FFMPEG_FAILED';
      reject(error);
    }
  });
  if (signal?.aborted) abort();
});

module.exports = { resolvePreciseFfmpeg, runPreciseCompose, probeFullBuild };
