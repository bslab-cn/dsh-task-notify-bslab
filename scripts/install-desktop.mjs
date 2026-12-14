#!/usr/bin/env node
/**
 * 桌面端安全安装、卸载与状态核查脚本
 * 支持：--status / --uninstall / --profile <dir>
 * 安全原则：写入前备份原文件、幂等锚点写入、绝不强杀 DSH 进程。
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");
export const PLUGIN_NAME = "dsh-focus-summon";

const BEGIN_MARKER = "# >>> dsh-focus-summon begin >>>";
const END_MARKER = "# <<< dsh-focus-summon end <<<";

export function parseInstallArgs(argv = process.argv.slice(2)) {
  let mode = "install";
  let profileDir =
    process.env.DSH_PROFILE_DIR || path.join(os.homedir(), ".dsh", "profiles", "desktop");
  let jsonOutput = false;
  let skipBuild = false;
  let resetConfig = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--uninstall") {
      mode = "uninstall";
    } else if (arg === "--status") {
      mode = "status";
    } else if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--skip-build") {
      skipBuild = true;
    } else if (arg === "--reset-config") {
      resetConfig = true;
    } else if (arg === "--profile" && i + 1 < argv.length) {
      profileDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }

  return { mode, profileDir, jsonOutput, skipBuild, resetConfig };
}

let backupSeq = 0;
let atomicSeq = 0;

function writeFileAtomic(filePath, content) {
  atomicSeq += 1;
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${atomicSeq}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // 忽略清理临时文件失败
    }
    throw err;
  }
}

function replaceSymlinkAtomic(targetPath, linkPath) {
  atomicSeq += 1;
  const tmpLink = `${linkPath}.tmp-link-${process.pid}-${Date.now()}-${atomicSeq}`;
  try {
    symlinkSync(targetPath, tmpLink, "dir");
    renameSync(tmpLink, linkPath);
  } catch (err) {
    try {
      if (isSymlink(tmpLink)) unlinkSync(tmpLink);
    } catch {
      // 忽略清理临时软链失败
    }
    throw err;
  }
}

function createUniqueBackup(filePath) {
  if (!existsSync(filePath)) return null;
  const now = new Date();
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, "");
  const hms = now.toISOString().slice(11, 19).replace(/:/g, "");
  // 首份按当日兼容名保留，同日二次修改每次建立独立唯一时间戳备份，绝不覆盖用户手动修改
  const firstCandidate = `${filePath}.bak-before-focus-summon-${ymd}`;
  let backupPath = firstCandidate;
  if (existsSync(backupPath)) {
    backupSeq += 1;
    backupPath = `${filePath}.bak-before-focus-summon-${ymd}-${hms}-${now.getMilliseconds()}-${backupSeq}`;
  }
  copyFileSync(filePath, backupPath);
  return backupPath;
}

function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  const raw = readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMarkedPatchBlock() {
  const body = [
    "- id: focus-summon",
    `  name: "${PLUGIN_NAME}"`,
    "  config:",
    "    enabled: true",
    "    idleGuardMs: 2000",
    "    previewLeadMs: 1200",
    "    snoozeMinutes: 5",
    "    autoReturnDelayMs: 1200",
    "    maxPinnedSessions: 2",
    "    autoReturnOnSubmit: true",
    "    warpCursor: false",
    "    summonWidthRatio: 0.72",
    "    summonHeightRatio: 0.86",
    "    enableNativeBridge: true",
    "    enableNativeHud: true",
    "    assistUnpinnedBlocking: true",
    '    summonPresentation: "sidebar_pin_bounce"',
    "    autoPinLongTurnSec: 15",
    "    avoidWhenLocked: true",
    "    avoidWhenFullscreen: true",
    "    avoidMeetingApps: true",
    "    blockedAppPatterns:",
    '      - "us.zoom.xos"',
    '      - "com.tencent.meeting"',
    '      - "wemeet"',
    '      - "com.microsoft.teams"',
    '      - "com.cisco.webex"',
    '      - "com.obsproject.obs-studio"',
    '      - "com.loom.desktop"',
    '      - "com.apple.facetime"',
    "    quietHoursEnabled: false",
    '    quietHoursStart: "22:30"',
    '    quietHoursEnd: "08:00"',
    "    reconcileManualReturn: true",
    '    manualReturnBehavior: "dismiss"',
    "    summonGraceMs: 2500",
    "    procrastinationThreshold: 3",
    "    tomorrowResumeHour: 9",
    "    tomorrowResumeMinute: 30",
    "    enableWebNotification: true",
    "    enableSoundCue: false",
  ].join("\n");
  return `${BEGIN_MARKER}\n${body}\n${END_MARKER}`;
}

export function upsertMarkedBlock(existingText, blockText, { preserveExisting = false } = {}) {
  const source = String(existingText || "");
  const pattern = new RegExp(
    `${escapeRegExp(BEGIN_MARKER)}[\\s\\S]*?${escapeRegExp(END_MARKER)}`,
    "m",
  );
  if (pattern.test(source)) {
    if (preserveExisting) {
      return source;
    }
    const replaced = source.replace(pattern, blockText);
    return replaced.endsWith("\n") ? replaced : `${replaced}\n`;
  }
  const trimmed = source.trimEnd();
  if (!trimmed) {
    return `${blockText}\n`;
  }
  return `${trimmed}\n\n${blockText}\n`;
}

export function removeMarkedBlock(existingText) {
  const source = String(existingText || "");
  if (!source.includes(BEGIN_MARKER) || !source.includes(END_MARKER)) {
    // 锚点不存在时保持原文字节 100% 不变（绝不破坏其他插件的 YAML 多行文本空行）
    return source;
  }
  // 精确切除锚点块及由插入产生的分隔换行，不触碰锚点之外的任何空行与末尾换行
  const pattern = new RegExp(
    `(?:\\r?\\n){0,2}${escapeRegExp(BEGIN_MARKER)}[\\s\\S]*?${escapeRegExp(END_MARKER)}(?:\\r?\\n)?`,
    "m",
  );
  const cleaned = source.replace(pattern, (match, offset) => {
    const before = source.slice(0, offset);
    const after = source.slice(offset + match.length);
    if (before.length > 0 && after.length > 0) {
      return match.startsWith("\r\n") ? "\r\n" : "\n";
    }
    if (before.length > 0 && after.length === 0) {
      if (match.startsWith("\r\n\r\n")) return "\r\n";
      if (match.startsWith("\n\n")) return "\n";
    }
    return "";
  });
  return cleaned;
}

function addBundleName(arr) {
  const list = Array.isArray(arr) ? arr.map((x) => String(x)) : [];
  if (!list.includes(PLUGIN_NAME)) {
    list.push(PLUGIN_NAME);
  }
  return list;
}

function removeBundleName(arr) {
  if (!Array.isArray(arr)) return arr;
  return arr.filter((item) => item !== PLUGIN_NAME);
}

function resolveSymlinkTarget(symlinkPath) {
  if (!isSymlink(symlinkPath)) return null;
  try {
    return path.resolve(path.dirname(symlinkPath), readlinkSync(symlinkPath));
  } catch {
    return null;
  }
}

export function installToProfile({ profileDir, pluginRoot = PLUGIN_ROOT, resetConfig = false }) {
  const resolvedRoot = path.resolve(pluginRoot);
  const pkgPath = path.join(profileDir, "package.json");
  const patchPath = path.join(profileDir, "cordis.patch.yml");
  const nodeModulesDir = path.join(profileDir, "node_modules");
  const symlinkPath = path.join(nodeModulesDir, PLUGIN_NAME);

  // 0. 前置冲突与合法性校验：全部通过后才执行任何硬盘写入，失败零副作用
  if ((existsSync(symlinkPath) || isSymlink(symlinkPath)) && !isSymlink(symlinkPath)) {
    throw new Error(`目标位置已存在非软链接目录或文件：${symlinkPath}，请先手动处理`);
  }
  const pkgExisted = existsSync(pkgPath);
  const patchExisted = existsSync(patchPath);
  const prevSymlinkTarget = resolveSymlinkTarget(symlinkPath);

  const pkg = readJsonSafe(pkgPath, {
    name: "dsh-profile",
    private: true,
    dependencies: {},
  });

  mkdirSync(profileDir, { recursive: true });
  mkdirSync(nodeModulesDir, { recursive: true });

  const pkgBackup = createUniqueBackup(pkgPath);
  const patchBackup = createUniqueBackup(patchPath);

  try {
    // 1. 原子更新 profile package.json
    if (!pkg.dependencies || typeof pkg.dependencies !== "object") {
      pkg.dependencies = {};
    }
    pkg.dependencies[PLUGIN_NAME] = `link:${resolvedRoot}`;

    if (pkg.dsh && typeof pkg.dsh === "object" && pkg.dsh.profile && typeof pkg.dsh.profile === "object") {
      pkg.dsh.profile.bundles = addBundleName(pkg.dsh.profile.bundles);
    } else if (pkg.dsh && Array.isArray(pkg.dsh.bundles)) {
      pkg.dsh.bundles = addBundleName(pkg.dsh.bundles);
    } else if (Array.isArray(pkg.bundles)) {
      pkg.bundles = addBundleName(pkg.bundles);
    } else {
      pkg.dsh = pkg.dsh && typeof pkg.dsh === "object" ? pkg.dsh : {};
      pkg.dsh.profile = { bundles: addBundleName([]) };
    }
    writeFileAtomic(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

    // 2. 原子替换 node_modules/dsh-focus-summon 软链接（失败绝不丢失原软链）
    replaceSymlinkAtomic(resolvedRoot, symlinkPath);

    // 3. 原子幂等写入 cordis.patch.yml 锚点配置覆盖区块（已存在锚点块时默认保留用户手动配置，除非显式 resetConfig）
    const existingPatch = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : "";
    const updatedPatch = upsertMarkedBlock(existingPatch, buildMarkedPatchBlock(), {
      preserveExisting: !resetConfig,
    });
    if (updatedPatch !== existingPatch) {
      writeFileAtomic(patchPath, updatedPatch);
    }
  } catch (err) {
    // 完整事务回滚：无论在写入途中哪一步失败，全部还原至本次操作前原样（并清理本轮新建的残留文件）
    try {
      if (pkgExisted && pkgBackup && existsSync(pkgBackup)) {
        writeFileAtomic(pkgPath, readFileSync(pkgBackup, "utf8"));
      } else if (!pkgExisted && existsSync(pkgPath)) {
        unlinkSync(pkgPath);
      }
      if (patchExisted && patchBackup && existsSync(patchBackup)) {
        writeFileAtomic(patchPath, readFileSync(patchBackup, "utf8"));
      } else if (!patchExisted && existsSync(patchPath)) {
        unlinkSync(patchPath);
      }
      if (prevSymlinkTarget) {
        if (resolveSymlinkTarget(symlinkPath) !== prevSymlinkTarget) {
          replaceSymlinkAtomic(prevSymlinkTarget, symlinkPath);
        }
      } else if (isSymlink(symlinkPath)) {
        unlinkSync(symlinkPath);
      }
    } catch {
      // 忽略回滚次生错误，向上抛出原异常
    }
    throw err;
  }

  return getProfileStatus({ profileDir, pluginRoot: resolvedRoot });
}

export function uninstallFromProfile({ profileDir, pluginRoot = PLUGIN_ROOT }) {
  const resolvedRoot = path.resolve(pluginRoot);
  const pkgPath = path.join(profileDir, "package.json");
  const patchPath = path.join(profileDir, "cordis.patch.yml");
  const symlinkPath = path.join(profileDir, "node_modules", PLUGIN_NAME);

  const linkTarget = resolveSymlinkTarget(symlinkPath);
  const linkBelongsToUs = linkTarget === resolvedRoot;
  const linkBelongsToOther = linkTarget !== null && linkTarget !== resolvedRoot;

  // 顶层归属强校验：即使缺少 package.json，只要软链指向其他实例，一律零改动立即返回
  if (linkBelongsToOther) {
    return getProfileStatus({ profileDir, pluginRoot: resolvedRoot });
  }

  let pkgBelongsToUs = false;
  let pkgObj = null;
  if (existsSync(pkgPath)) {
    pkgObj = readJsonSafe(pkgPath, {});
    const depVal = pkgObj?.dependencies?.[PLUGIN_NAME];
    const depPointsToUs =
      depVal === `link:${resolvedRoot}` || depVal === `file:${resolvedRoot}`;
    const depPointsToOther = typeof depVal === "string" && !depPointsToUs;
    if (depPointsToOther) {
      // 严禁误删指向其他目录/实例的依赖登记与配置区块
      return getProfileStatus({ profileDir, pluginRoot: resolvedRoot });
    }
    pkgBelongsToUs = depPointsToUs || (!depVal && linkBelongsToUs);
  }

  if (pkgObj && pkgBelongsToUs) {
    createUniqueBackup(pkgPath);
    if (pkgObj.dependencies && typeof pkgObj.dependencies === "object") {
      delete pkgObj.dependencies[PLUGIN_NAME];
    }
    if (pkgObj.dsh?.profile && Array.isArray(pkgObj.dsh.profile.bundles)) {
      pkgObj.dsh.profile.bundles = removeBundleName(pkgObj.dsh.profile.bundles);
    }
    if (pkgObj.dsh && Array.isArray(pkgObj.dsh.bundles)) {
      pkgObj.dsh.bundles = removeBundleName(pkgObj.dsh.bundles);
    }
    if (Array.isArray(pkgObj.bundles)) {
      pkgObj.bundles = removeBundleName(pkgObj.bundles);
    }
    writeFileAtomic(pkgPath, `${JSON.stringify(pkgObj, null, 2)}\n`);
  }

  if (linkBelongsToUs) {
    unlinkSync(symlinkPath);
  }

  if (existsSync(patchPath)) {
    const existingPatch = readFileSync(patchPath, "utf8");
    if (existingPatch.includes(BEGIN_MARKER) && existingPatch.includes(END_MARKER)) {
      createUniqueBackup(patchPath);
      const updatedPatch = removeMarkedBlock(existingPatch);
      writeFileAtomic(patchPath, updatedPatch);
    }
  }

  return getProfileStatus({ profileDir, pluginRoot: resolvedRoot });
}

function isSymlink(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function getProfileStatus({ profileDir, pluginRoot = PLUGIN_ROOT }) {
  const pkgPath = path.join(profileDir, "package.json");
  const patchPath = path.join(profileDir, "cordis.patch.yml");
  const symlinkPath = path.join(profileDir, "node_modules", PLUGIN_NAME);
  const bridgeBinPath = path.join(pluginRoot, "native", "bin", "macos-window-bridge");

  let dependencyLinked = false;
  let bundleRegistered = false;
  if (existsSync(pkgPath)) {
    try {
      const pkg = readJsonSafe(pkgPath, {});
      const depVal = pkg?.dependencies?.[PLUGIN_NAME];
      dependencyLinked = typeof depVal === "string" && depVal === `link:${pluginRoot}`;
      const bundlesProfile = Array.isArray(pkg?.dsh?.profile?.bundles)
        ? pkg.dsh.profile.bundles
        : [];
      const bundlesA = Array.isArray(pkg?.dsh?.bundles) ? pkg.dsh.bundles : [];
      const bundlesB = Array.isArray(pkg?.bundles) ? pkg.bundles : [];
      bundleRegistered =
        bundlesProfile.includes(PLUGIN_NAME) ||
        bundlesA.includes(PLUGIN_NAME) ||
        bundlesB.includes(PLUGIN_NAME);
    } catch {
      dependencyLinked = false;
      bundleRegistered = false;
    }
  }

  let symlinkValid = false;
  let symlinkTarget = null;
  if (isSymlink(symlinkPath)) {
    try {
      symlinkTarget = readlinkSync(symlinkPath);
      symlinkValid = path.resolve(path.dirname(symlinkPath), symlinkTarget) === pluginRoot;
    } catch {
      symlinkValid = false;
    }
  }

  let patchPresent = false;
  if (existsSync(patchPath)) {
    const content = readFileSync(patchPath, "utf8");
    patchPresent = content.includes(BEGIN_MARKER) && content.includes(END_MARKER);
  }

  const bridgeBuilt = existsSync(bridgeBinPath);
  const installed = dependencyLinked && bundleRegistered && symlinkValid && patchPresent;

  return {
    installed,
    profileDir,
    pluginRoot,
    dependencyLinked,
    bundleRegistered,
    symlinkValid,
    symlinkTarget,
    patchPresent,
    bridgeBuilt,
    bridgeBinPath,
  };
}

function main() {
  const opts = parseInstallArgs(process.argv.slice(2));
  let status;
  if (opts.mode === "uninstall") {
    status = uninstallFromProfile({ profileDir: opts.profileDir });
    if (opts.jsonOutput) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`[dsh-focus-summon] 已安全从 ${opts.profileDir} 卸载插件配置与软链接。`);
      console.log("[dsh-focus-summon] 请在合适时机手动重启 DeepSeek Harness 以生效。");
    }
    return;
  }

  if (opts.mode === "status") {
    status = getProfileStatus({ profileDir: opts.profileDir });
    if (opts.jsonOutput) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`[dsh-focus-summon] 配置目录：${status.profileDir}`);
      console.log(`  - 已完整安装：${status.installed ? "是" : "否"}`);
      console.log(`  - package.json 链接依赖：${status.dependencyLinked ? "正常" : "未写入"}`);
      console.log(`  - bundles 注册：${status.bundleRegistered ? "正常" : "未写入"}`);
      console.log(`  - node_modules 软链接：${status.symlinkValid ? "正常" : "未建立或指向不一致"}`);
      console.log(`  - cordis.patch.yml 区块：${status.patchPresent ? "正常" : "未写入"}`);
      console.log(`  - macOS 原生调度桥：${status.bridgeBuilt ? "已编译" : "未编译"}`);
    }
    return;
  }

  status = installToProfile({ profileDir: opts.profileDir, resetConfig: opts.resetConfig });
  if (opts.jsonOutput) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log(`[dsh-focus-summon] 安装成功，目标配置目录：${status.profileDir}`);
    if (!status.bridgeBuilt && process.platform === "darwin") {
      console.log("[dsh-focus-summon] 提示：检测到原生窗口调度桥尚未编译，请运行 npm run build:bridge。");
    }
    console.log("[dsh-focus-summon] 为避免中断当前工作，未自动重启 DeepSeek Harness；请手动重载或重启客户端以生效。");
  }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
