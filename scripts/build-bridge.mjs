#!/usr/bin/env node
/**
 * 构建 macOS 原生窗口调度桥接工具（native/bin/macos-window-bridge）
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const srcPath = path.join(rootDir, "native", "macos-window-bridge.swift");
const binDir = path.join(rootDir, "native", "bin");
const outPath = path.join(binDir, "macos-window-bridge");

const force = process.argv.includes("--force");

function main() {
  if (process.platform !== "darwin") {
    console.log("[dsh-focus-summon] 当前系统非 macOS，跳过编译原生窗口调度桥。");
    return;
  }

  if (!existsSync(srcPath)) {
    console.error(`[dsh-focus-summon] 未找到源码文件：${srcPath}`);
    process.exitCode = 1;
    return;
  }

  try {
    execFileSync("which", ["swiftc"], { stdio: "ignore" });
  } catch {
    console.error("[dsh-focus-summon] 未检测到 swiftc，请先安装 Xcode Command Line Tools（xcode-select --install）。");
    process.exitCode = 1;
    return;
  }

  if (!force && existsSync(outPath)) {
    const srcStat = statSync(srcPath);
    const outStat = statSync(outPath);
    if (outStat.mtimeMs >= srcStat.mtimeMs) {
      console.log(`[dsh-focus-summon] 原生窗口调度桥已是最新，无需重新编译：${outPath}`);
      return;
    }
  }

  mkdirSync(binDir, { recursive: true });
  console.log("[dsh-focus-summon] 正在编译 macOS 原生窗口调度桥...");

  try {
    execFileSync(
      "swiftc",
      [
        "-O",
        "-parse-as-library",
        "-framework",
        "Cocoa",
        "-framework",
        "ApplicationServices",
        srcPath,
        "-o",
        outPath,
      ],
      { stdio: "inherit" },
    );
    console.log(`[dsh-focus-summon] 编译完成：${outPath}`);
  } catch (err) {
    console.error("[dsh-focus-summon] 编译失败：", err?.message || err);
    process.exitCode = 1;
  }
}

main();
