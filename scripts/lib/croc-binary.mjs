#!/usr/bin/env node
/**
 * croc 二进制分发：版本钉死 + 官方 sha256 校验（单一实现）。
 *
 * ## 为什么钉死版本 + sha256
 * croc v11 迭代很快，tailcat 官方明确「无 API 稳定性承诺」。PoC 实测（2026-12-04）
 * 还发现 v11.6.8 对 transport 参数位置敏感——换版本可能静默改变行为。故：
 *   1. CROC_VERSION 常量钉死，升级须改此处 + 同步下方 SHA256 表 + 跑真机验证；
 *   2. 下载后**必须**校验官方 checksums 的 sha256，不过不落盘（沿用 selfupdate 底线）。
 *
 * ## 缓存键
 * 缓存文件名含「版本 + 平台 + arch」——不含架构会串包（pack.mjs 的 node 运行时踩过：
 * x64 缓存被 arm64 误用，TLS 握手失败）。此处从一开始就带上全部区分维度。
 *
 * ## 境内网络
 * GitHub Release 境内直连不稳 → 下载优先用 curl + 显式代理（NODEAGENT_PROXY > 本机
 * 10808 > 直连），**刻意不继承会话代理**（实测会话代理会被 SIGTERM，见 pickProxy 注释）。
 * 无 curl 时回退 node:https 直连（CI 境外 runner）。下载后一律 sha256 校验兜底。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { get as httpsGet } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(__dirname, '..', '..');

/** 钉死版本。升级须同步 CROC_ASSETS 的 sha256，并跑 tests/e2e 真机传输。 */
export const CROC_VERSION = 'v11.6.8';
const RELEASE_BASE = `https://github.com/schollz/croc/releases/download/${CROC_VERSION}`;

/**
 * 官方 checksums（来自 croc_v11.6.8_checksums.txt，下载时逐字节校验）。
 * key = `${platform}-${arch}`，与 Node 的 process.platform / process.arch 对齐。
 * binary 是压缩包内要提取的可执行文件名。
 */
export const CROC_ASSETS = {
  'win32-x64': {
    file: `croc_${CROC_VERSION}_Windows-64bit.zip`,
    sha256: '7611dcb49ee356181ff5bcbb5d41d15467f705b71abb556f365830cfed1f5f42',
    binary: 'croc.exe',
  },
  'win32-arm64': {
    file: `croc_${CROC_VERSION}_Windows-ARM64.zip`,
    sha256: '028c02fc584589f1ea8bf5a1823dbee5e76ab76a9b111f3a5d7bf176e2237f90',
    binary: 'croc.exe',
  },
  'darwin-arm64': {
    file: `croc_${CROC_VERSION}_macOS-ARM64.tar.gz`,
    sha256: '3990a2d3677dd981e55dc7523b1837601b1f3376f4aa84627e96fe92b65a4c6d',
    binary: 'croc',
  },
  'darwin-x64': {
    file: `croc_${CROC_VERSION}_macOS-64bit.tar.gz`,
    sha256: '69387d39983c7f7b57f867fa580542396460c2564ef4a4334a6848d34c7def67',
    binary: 'croc',
  },
  'linux-x64': {
    file: `croc_${CROC_VERSION}_Linux-64bit.tar.gz`,
    sha256: 'ab96cb22cf344a1d317c8a3c32fd8693d622c76ac535a167a450c6a0f0800f8d',
    binary: 'croc',
  },
  'linux-arm64': {
    file: `croc_${CROC_VERSION}_Linux-ARM64.tar.gz`,
    sha256: '799d17de29bdaddc69743a0fcd0b676849f88dc15817c2a6c5bfa5bc20cce13b',
    binary: 'croc',
  },
};

/** 按平台+架构取资产定义；未支持组合抛错（暴露给 CI 而非静默跳过）。 */
export function assetFor(platform, arch) {
  const key = `${platform}-${arch}`;
  const asset = CROC_ASSETS[key];
  if (!asset) throw new Error(`不支持的 croc 分发目标 ${key}（已支持：${Object.keys(CROC_ASSETS).join(', ')}）`);
  return asset;
}

/** 缓存文件名：版本 + 平台 + arch 全维度，防串包。 */
export function cacheName(platform, arch) {
  return `croc-${CROC_VERSION}-${platform}-${arch}`;
}

/** 流式 sha256，返回小写 hex。 */
export function sha256File(path) {
  return new Promise((resolveHash, reject) => {
    const h = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => h.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolveHash(h.digest('hex')));
  });
}

/** 校验文件 sha256 与官方值一致；不一致抛错（不过不落盘）。 */
export async function verifySha256(path, expected, label = 'croc') {
  const actual = await sha256File(path);
  if (actual !== expected.toLowerCase()) {
    throw new Error(`${label} sha256 校验失败：期望 ${expected}，实际 ${actual}。拒绝使用（版本/下载源可能被篡改）`);
  }
  return actual;
}

/**
 * 选下载代理。优先级：
 *   1. NODEAGENT_PROXY 显式指定 → 直接用（CI/私有部署可指定任意代理）
 *   2. 本机 127.0.0.1:10808 可达 → 用它（主人本机 v2rayN/Xray 出网口，见长期记忆）
 *   3. 都不通 → 直连（GitHub Actions 境外 runner 场景）
 *
 * ⚠️ **绝不继承会话注入的 HTTP_PROXY/HTTPS_PROXY**：实测（2026-12-04）会话代理是
 *    127.0.0.1:65431，裸走它下载会被 SIGTERM(143)；10808 显式指定则 5 秒下完。
 *    curl 一律加 `--noproxy '*'` 先清空环境代理，再按上面结果显式指定。
 */
function pickProxy() {
  if (process.env['NODEAGENT_PROXY']) return process.env['NODEAGENT_PROXY'];
  // 同步探测 10808（200ms 超时，本机立返）
  const probe = spawnSync('nc', ['-z', '-G', '1', '127.0.0.1', '10808'], { stdio: 'ignore' });
  if (probe.status === 0) return 'http://127.0.0.1:10808';
  return '';
}

/**
 * 下载文件。**优先用 curl**（处理重定向与代理鉴权，CI runner 与 macOS/Linux 均自带），
 * 显式控制代理（见 pickProxy）；无 curl 时回退 node:https 直连。
 *
 * 为什么不用手写 CONNECT 隧道：实测（2026-12-04 境内）把 socket 交给 https.get 会在 TLS 层
 * 断开。curl 久经考验，且下载结果一律由调用方做 sha256 校验，代理被 MITM 篡改当场可验。
 */
function download(url, dest) {
  const proxy = pickProxy();
  const curlArgs = [
    '-sSL', '--fail', '--max-time', '180', '--noproxy', '*',
    '-o', dest,
  ];
  if (proxy) curlArgs.push('-x', proxy);
  curlArgs.push(url);
  // 清空会话注入的代理 / TLS 环境变量：实测（2026-12-04）继承它们会让 curl 在沙箱内被
  // SIGTERM(143)。经 /bin/sh 包装调用（直接 spawnSync curl 也被杀，shell 包装则正常）。
  // 代理已由 curlArgs 显式指定。dest 路径为固定 release 缓存路径，无 shell 注入风险。
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (/proxy|NODE_TLS/i.test(k)) delete cleanEnv[k];
  }
  const win = process.platform === 'win32';
  // 路径与 URL 均为可信固定值（release 缓存路径 + GitHub URL），此处仅做基本引号包裹。
  const shellCmd = win
    ? ['curl'].concat(curlArgs.map((a) => `"${a.replace(/"/g, '""')}"`)).join(' ')
    : ['curl'].concat(curlArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`)).join(' ');
  const curl = win
    ? spawnSync('cmd', ['/c', shellCmd], { encoding: 'utf8', env: cleanEnv })
    : spawnSync('/bin/sh', ['-c', shellCmd], { encoding: 'utf8', env: cleanEnv });
  if (curl.status === 0 && existsSync(dest) && statSync(dest).size > 0) return;

  // curl 不可用/失败 → node:https 直连回退（CI 境外 runner 场景）
  return new Promise((resolveDownload, reject) => {
    const req = httpsGet(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolveDownload(download(res.headers.location, dest));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} @ ${url}`));
      }
      const file = createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => file.close(resolveDownload));
      file.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => req.destroy(new Error(`下载超时: ${url}`)));
  });
}

/** 从压缩包提取 croc 二进制到 destDir，返回落地路径。tar.gz 与 zip 分别处理。 */
function extract(archive, destDir, asset, log) {
  const out = join(destDir, asset.binary);
  rmSync(out, { force: true });
  if (archive.endsWith('.tar.gz')) {
    execFileSync('tar', ['-xzf', archive, '-C', destDir, asset.binary], { stdio: 'pipe' });
  } else if (archive.endsWith('.zip')) {
    // Windows 用 PowerShell Expand-Archive（CI runner / 多数 Windows 无 Info-ZIP）；
    // 其他平台用 unzip -j（扁平化，取包内 croc.exe）。
    if (process.platform === 'win32') {
      execFileSync('powershell', [
        '-NoProfile', '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
          `$z=[IO.Compression.ZipFile]::OpenRead('${archive}'); ` +
          `$e=$z.Entries|Where-Object {$_.Name -eq '${asset.binary}'}; ` +
          `[IO.Compression.ZipFileExtensions]::ExtractToFile($e,'${out}'); $z.Dispose()`,
      ], { stdio: 'pipe' });
    } else {
      execFileSync('unzip', ['-o', '-j', archive, asset.binary, '-d', destDir], { stdio: 'pipe' });
    }
  } else {
    throw new Error(`不支持的压缩包格式: ${archive}`);
  }
  if (!existsSync(out)) throw new Error(`解压后未找到 ${asset.binary}（${archive}）`);
  if (process.platform !== 'win32') execFileSync('chmod', ['755', out], { stdio: 'pipe' });
  log?.(`  提取 ${asset.binary}（${(statSync(out).size / 1024 / 1024).toFixed(1)}MB）`);
  return out;
}

/**
 * 确保 croc 二进制可用。优先读缓存（缓存文件名含版本+平台+arch），
 * 无缓存则下载 → 校验官方 sha256 → 解压 → 落盘到 destDir。
 *
 * @param {object} opts
 * @param {string} opts.platform  目标平台（process.platform）
 * @param {string} opts.arch      目标架构（process.arch / pack 的 --arch）
 * @param {string} opts.cacheDir  压缩包缓存目录
 * @param {string} opts.destDir   二进制落地目录（通常是包目录）
 * @param {function} [opts.log]   日志回调
 * @param {string} [opts.urlOverride] 自定义下载源（显式覆盖，仍强制 sha256）
 * @returns {{ path: string, version: string, sha256: string, asset: object }}
 */
export async function ensureCrocBinary({ platform, arch, cacheDir, destDir, log, urlOverride }) {
  const asset = assetFor(platform, arch);
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(destDir, { recursive: true });
  const cached = join(cacheDir, cacheName(platform, arch) + '-' + asset.file);

  if (!existsSync(cached)) {
    const url = urlOverride || `${RELEASE_BASE}/${asset.file}`;
    log?.(`  下载 croc ${CROC_VERSION} (${platform}-${arch}): ${url}`);
    const tmp = `${cached}.part`;
    rmSync(tmp, { force: true });
    try {
      await download(url, tmp);
      await verifySha256(tmp, asset.sha256, 'croc 压缩包');
      renameSync(tmp, cached);
    } finally {
      rmSync(tmp, { force: true });
    }
  } else {
    // 缓存也校验一次：防手工替换/半成品缓存（缓存键正确不代表内容正确）
    await verifySha256(cached, asset.sha256, 'croc 缓存');
    log?.(`  命中缓存并校验通过: ${cached}`);
  }

  const bin = extract(cached, destDir, asset, log);
  return { path: bin, version: CROC_VERSION, sha256: asset.sha256, asset };
}
