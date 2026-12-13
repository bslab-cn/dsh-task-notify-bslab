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
    } else if (arg === "--profile" && i + 1 < argv.length) {
      profileDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }

  return { mode, profileDir, jsonOutput, skipBuild };
}

function backupFileOnce(filePath) {
  if (!existsSync(filePath)) return null;
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const backupPath = `${filePath}.bak-before-focus-summon-${stamp}`;
  if (!existsSync(backupPath)) {
    copyFileSync(filePath, backupPath);
  }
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
    "    previewLeadMs: 3000",
    "    snoozeMinutes: 5",
    "    autoReturnDelayMs: 300",
    "    maxPinnedSessions: 2",
    "    autoReturnOnSubmit: true",
    "    warpCursor: false",
    "    summonWidthRatio: 0.72",
    "    summonHeightRatio: 0.86",
    "    enableNativeBridge: true",
    "    enableNativeHud: true",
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

export function upsertMarkedBlock(existingText, blockText) {
  const source = String(existingText || "");
  const pattern = new RegExp(
    `${escapeRegExp(BEGIN_MARKER)}[\\s\\S]*?${escapeRegExp(END_MARKER)}`,
    "m",
  );
  if (pattern.test(source)) {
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
  const pattern = new RegExp(
    `\\n?${escapeRegExp(BEGIN_MARKER)}[\\s\\S]*?${escapeRegExp(END_MARKER)}\\n?`,
    "gm",
  );
  const cleaned = source.replace(pattern, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return cleaned ? `${cleaned}\n` : "";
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

export function installToProfile({ profileDir, pluginRoot = PLUGIN_ROOT }) {
  mkdirSync(profileDir, { recursive: true });
  const pkgPath = path.join(profileDir, "package.json");
  const patchPath = path.join(profileDir, "cordis.patch.yml");
  const nodeModulesDir = path.join(profileDir, "node_modules");
  const symlinkPath = path.join(nodeModulesDir, PLUGIN_NAME);

  // 1. 备份并更新 profile package.json
  backupFileOnce(pkgPath);
  const pkg = readJsonSafe(pkgPath, {
    name: "dsh-profile",
    private: true,
    dependencies: {},
  });
  if (!pkg.dependencies || typeof pkg.dependencies !== "object") {
    pkg.dependencies = {};
  }
  pkg.dependencies[PLUGIN_NAME] = `link:${pluginRoot}`;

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
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

  // 2. 建立 node_modules/dsh-focus-summon 软链接
  mkdirSync(nodeModulesDir, { recursive: true });
  if (existsSync(symlinkPath) || isSymlink(symlinkPath)) {
    if (isSymlink(symlinkPath)) {
      unlinkSync(symlinkPath);
    } else {
      throw new Error(`目标位置已存在非软链接目录或文件：${symlinkPath}，请先手动处理`);
    }
  }
  symlinkSync(pluginRoot, symlinkPath, "dir");

  // 3. 备份并幂等写入 cordis.patch.yml 锚点配置覆盖区块（避免与 bundle 的 - insert 重复插入）
  backupFileOnce(patchPath);
  const existingPatch = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : "";
  const updatedPatch = upsertMarkedBlock(existingPatch, buildMarkedPatchBlock());
  writeFileSync(patchPath, updatedPatch, "utf8");

  return getProfileStatus({ profileDir, pluginRoot });
}

export function uninstallFromProfile({ profileDir, pluginRoot = PLUGIN_ROOT }) {
  const pkgPath = path.join(profileDir, "package.json");
  const patchPath = path.join(profileDir, "cordis.patch.yml");
  const symlinkPath = path.join(profileDir, "node_modules", PLUGIN_NAME);

  if (existsSync(pkgPath)) {
    backupFileOnce(pkgPath);
    const pkg = readJsonSafe(pkgPath, {});
    if (pkg.dependencies && typeof pkg.dependencies === "object") {
      delete pkg.dependencies[PLUGIN_NAME];
    }
    if (pkg.dsh?.profile && Array.isArray(pkg.dsh.profile.bundles)) {
      pkg.dsh.profile.bundles = removeBundleName(pkg.dsh.profile.bundles);
    }
    if (pkg.dsh && Array.isArray(pkg.dsh.bundles)) {
      pkg.dsh.bundles = removeBundleName(pkg.dsh.bundles);
    }
    if (Array.isArray(pkg.bundles)) {
      pkg.bundles = removeBundleName(pkg.bundles);
    }
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  }

  if (isSymlink(symlinkPath)) {
    unlinkSync(symlinkPath);
  }

  if (existsSync(patchPath)) {
    backupFileOnce(patchPath);
    const existingPatch = readFileSync(patchPath, "utf8");
    const updatedPatch = removeMarkedBlock(existingPatch);
    writeFileSync(patchPath, updatedPatch, "utf8");
  }

  return getProfileStatus({ profileDir, pluginRoot });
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

  status = installToProfile({ profileDir: opts.profileDir });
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
