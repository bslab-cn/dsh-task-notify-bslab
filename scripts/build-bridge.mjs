#!/usr/bin/env node
/**
 * 构建 macOS 原生工具套件：
 * 1. native/bin/macos-window-bridge（窗口调度与场景/空闲探针）
 * 2. native/bin/macos-preview-hud（主屏底缘非抢焦点悬浮预告 HUD）
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const binDir = path.join(rootDir, "native", "bin");
const force = process.argv.includes("--force");

const TARGETS = [
  {
    label: "macOS 原生窗口调度桥",
    src: path.join(rootDir, "native", "macos-window-bridge.swift"),
    out: path.join(binDir, "macos-window-bridge"),
    frameworks: ["Cocoa", "ApplicationServices"],
  },
  {
    label: "macOS 主屏原生非抢焦点 HUD 浮条",
    src: path.join(rootDir, "native", "macos-preview-hud.swift"),
    out: path.join(binDir, "macos-preview-hud"),
    frameworks: ["Cocoa"],
  },
];

function buildTarget(target) {
  if (!existsSync(target.src)) {
    console.error(`[dsh-focus-summon] 未找到源码文件：${target.src}`);
    return false;
  }

  if (!force && existsSync(target.out)) {
    const srcStat = statSync(target.src);
    const outStat = statSync(target.out);
    if (outStat.mtimeMs >= srcStat.mtimeMs) {
      console.log(`[dsh-focus-summon] ${target.label}已是最新，无需重新编译：${target.out}`);
      return true;
    }
  }

  console.log(`[dsh-focus-summon] 正在编译 ${target.label}...`);
  const args = ["-O", "-parse-as-library"];
  for (const fw of target.frameworks) {
    args.push("-framework", fw);
  }
  args.push(target.src, "-o", target.out);

  try {
    execFileSync("swiftc", args, { stdio: "inherit" });
    console.log(`[dsh-focus-summon] 编译完成：${target.out}`);
    return true;
  } catch (err) {
    console.error(`[dsh-focus-summon] ${target.label}编译失败：`, err?.message || err);
    return false;
  }
}

function main() {
  if (process.platform !== "darwin") {
    console.log("[dsh-focus-summon] 当前系统非 macOS，跳过编译原生工具套件。");
    return;
  }

  try {
    execFileSync("which", ["swiftc"], { stdio: "ignore" });
  } catch {
    console.error(
      "[dsh-focus-summon] 未检测到 swiftc，请先安装 Xcode Command Line Tools（xcode-select --install）。",
    );
    process.exitCode = 1;
    return;
  }

  mkdirSync(binDir, { recursive: true });
  let allOk = true;
  for (const target of TARGETS) {
    if (!buildTarget(target)) {
      allOk = false;
    }
  }
  if (!allOk) {
    process.exitCode = 1;
  }
}

main();
