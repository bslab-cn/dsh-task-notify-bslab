# BSLab · 后台任务提醒与多屏专注（`dsh-task-notify-bslab` v0.1.5）

[![npm version](https://img.shields.io/npm/v/dsh-task-notify-bslab?style=flat-square&color=e5b869&label=npm)](https://www.npmjs.com/package/dsh-task-notify-bslab)
[![npm downloads](https://img.shields.io/npm/dm/dsh-task-notify-bslab?style=flat-square&color=34d399&label=downloads)](https://www.npmjs.com/package/dsh-task-notify-bslab)
[![GitHub stars](https://img.shields.io/github/stars/bslab-cn/dsh-task-notify-bslab?style=flat-square&color=60a5fa)](https://github.com/bslab-cn/dsh-task-notify-bslab)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b5cf6?style=flat-square)](./LICENSE)

> **简体中文** | [English](./README.en.md) | 官网：[bslab.cn](https://bslab.cn) | [MIT License](./LICENSE)
>
> **v0.1.5 更新亮点**：修复标题闪烁期间切换会话导致新页面标题被旧基础标题覆盖的问题（实时追踪宿主标题更新并幂等剥离闪烁前缀）；外部策略引入 `mtime + size` 签名缓存，状态落盘升级为异步串行合并原子写。
>
> **DeepSeek Harness (DSH) 零打断后台任务完成、审批阻塞提醒与多屏专注插件（BSLab 系列）**
>
> 同时开好几个 AI 线程干活，最烦的从来不是 AI 慢——而是**跑完了你没看见、卡在「等待权限审批」你白等半小时；可一旦粗暴弹窗或强切会话，又瞬间打断你手头正在写的代码和思路。**
>
> `dsh-task-notify-bslab` 用一张**自动浮在左侧工作区顶部的清透磨砂卡片**彻底解决这对矛盾：**绝不切走当前会话、绝不抢键盘焦点**，后台跑满 15 秒的长活或任何审批/提问阻塞自动提醒你；开会投屏自动防社死避让，还支持「稍后提醒 / 明日 09:30 再办」跨重启不丢失。

---

## 效果演示

| 清透磨砂呼吸提醒卡片（零切走 · 零抢焦点） | 双屏防打字轻 HUD · 活跃会议投屏避让 · 明日 09:30 再办 |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/bslab-cn/dsh-task-notify-bslab/main/docs/assets/sidebar-cards.png" alt="左侧工作区顶部清透磨砂呼吸提醒卡片，零切走零抢焦点" width="440" /> | <img src="https://raw.githubusercontent.com/bslab-cn/dsh-task-notify-bslab/main/docs/assets/hud-shield.png" alt="双屏防打字轻 HUD 与零权限活跃会议投屏避让" width="440" /> |
| 左侧工作区顶部柔和呼吸卡片 · 点卡片才切换 · `✕` 0ms 消隐 | 主屏底缘非抢焦点轻 HUD · 零权限识别会议/投屏避让 · 跨重启明日 09:30 再办 |

---

## 一、3 秒看懂为什么装它？

| 痛点场景 | 系统角落通知 | 粗暴抢焦点弹窗 | **`dsh-task-notify-bslab`（本插件）** |
| :--- | :--- | :--- | :--- |
| 正在主屏写代码 / 另一个会话干活 | 角落一闪而过，半小时后才发现 | 突然切走会话/抢走键盘吞字 | **左侧工作区顶部浮出清透磨砂呼吸卡片，零打断、不切会话、不丢一个字** |
| 忘了手动点“关注/提醒” | 不会提醒，卡在审批白等半天 | 全量弹窗，闲聊几秒也吵死人 | **默认 15 秒长任务 & 审批/提问阻塞全自动提醒，短闲聊完全静默** |
| 正在开会 / 腾讯会议 / 投屏共享 | 照弹不误，当众社死 | 私人窗口直接弹到共享大屏 | **零录屏权限识别活跃会议与悬浮共享条，自动静默暂避（支持一键放行 60m）** |
| 手头正忙，想明天早上再看 | 划掉就彻底忘了 | 关掉就没下文 | **一键「稍后提醒」或「🌙 明日 09:30 再办」，隔夜关机重启 100% 准时履约** |

### 10 秒快速安装

```bash
# 通过 npm 安装（推荐）
dsh plugin add dsh-task-notify-bslab

# 或通过 GitHub 安装
dsh plugin add github:bslab-cn/dsh-task-notify-bslab

# 或本地一键安装到桌面端（自动备份原配置、绝不强杀运行中的 DSH）：
npm run build:bridge && npm run install:desktop
```

> **三档呈报方式自由切换**（设置 → 通用）：
> 1. **左侧工作区置顶跳动（默认 · 零打断）**：自动跟随明暗主题与侧边栏宽度，水波纹呼吸光点 + 细腻微流光，点卡片才切换、点 `✕` 0ms 消隐；
> 2. **原地窗口闪动**：窗口留在原屏幕不搬家、不抢键盘焦点，四周柔和脉冲光晕提醒；
> 3. **跨屏拉至主屏（macOS 双屏专属）**：主屏底缘非抢焦点原生 HUD 预告 → 停手后滑入主屏居中 → 批完 1.2s 自动退回副屏并还原前序软件焦点。

---

## 二、BSLab 系列 DSH 效率插件矩阵

访问 [bslab.cn](https://bslab.cn) 了解更多 DSH 桌面效率插件：
- **`dsh-task-notify-bslab`**（本插件）：后台任务完成、审批阻塞零打断提醒与多屏专注
- **`dsh-compact-preview-bslab`**：上下文 65% 自动压缩、实时施工进度、HTML 纠错画布与全格式产物预览
- **`dsh-image-video-canvas-bslab`**：多引擎 AI 生图与视频创作画布
- **`dsh-quota-gemini-bslab`**：多模型额度监控与免费 Gemini 中枢

---

## 三、核心能力一览

| 模块 | 核心特性 |
| :--- | :--- |
| **事件驱动状态机** | 支持 `turn/end`、`approval/asked`、`ask_user`、`agent/error` 多形态触发；自动隔离 `system/schedule/heartbeat/subagent/cron/goal` 非人类注入消息，防止后台任务误踢窗口；支持外部策略只读联动、优先级排队与拖延反哺信号。 |
| **SSE 实时零轮询推送** | 基于强鉴权 `GET /plugins/focus-summon/events` 建立低延迟实时事件流，内置 200ms 节流合并、25s 零空转心跳、连接上限淘汰、`instanceId` 跨重启版本重建与慢客户端背压销毁机制；断连自动指数退避并无缝降级轮询。 |
| **五道防社死物理护盾** | 原生探针毫秒级感知 **锁屏/屏保 > 系统认证浮窗 > 全屏演示/视频 > 会议与录屏软件（Zoom/腾讯会议/Teams/OBS/Loom 等）> 跨午夜免打扰时段**；探针异常时保守暂避，彻底杜绝投屏共享期间弹出私人窗口。 |
| **主屏原生非抢焦点 HUD** | 独立 Swift 6 守护进程（`NonActivatingHUDPanel`，`.nonactivatingPanel` + `canBecomeKey=false`），画在主屏正中底缘绝不抢占键盘焦点；按需拉起、闲置自动退出、支持点击「立即查看 / 缓刑 / 暂隐」，端到端绑定 `waitingSince` 防过期误点。 |
| **双屏物理态双向对账** | 自动识别用户已在主屏前台亲盯 DSH（`already_on_primary`），不挪窗、提交后绝不误踢回副屏；若用户手动把窗口拖回副屏或隐藏，过宽限期自动对账消隐并安全回退队列中其他待审批线程；四档零空转调度器 + 显示器热拔插实时感知。 |
| **关注列表与键盘流** | 顶栏 `📋` 实时角标与毛玻璃「📌 关注列表」总览浮层；可取消的退回撤销按钮；全局快捷键（`Esc` / `Cmd+Shift+D` / `Alt+Shift+R/S/A`）；支持「稍后提醒」与跨重启持久化的「明日 09:30 再办」。 |
| **生产级安全与韧性** | 全路由挂接 DSH 鉴权守卫、HTTP 方法强校验（405）、CSRF 同源校验（403）、64KB 载荷与慢速请求体看门狗（408/413）、三态窗口桥熔断器、三轨正交代际序号（防竞态与过期回滚）、坏快照自动备份自愈与 `0600` 权限收敛。 |
| **跨平台优雅降级** | 在 Linux / Windows、无辅助功能权限或熔断降级环境下，自动启用浏览器桌面通知（点击直达线程）、标签页标题闪烁与精准还原、零外链 Web Audio API 柔和双音提示。 |
| **本地复盘与脱敏体检** | 纯本地有界复盘账本（100 样本 / 30 天桶 / 50 会话上限）统计收尾率、中位响应耗时与防社死拦截分布；内置 7 项结构化体检（`/focus doctor`），严格字段白名单脱敏，可直接安全贴至 GitHub Issue。 |

---

## 四、状态流转与系统架构

```mermaid
stateDiagram-v2
    [*] --> watching: 点亮「📌 督办护航」
    watching --> waiting_idle: turn/end · approval/asked · ask_user · agent/error
    waiting_idle --> waiting_idle: 正在打字（主屏原生 HUD 预告）或命中防社死禁区（静默暂避）
    waiting_idle --> summoned: 停手达标 + 场景安全（双屏居中呈报 / 单屏置顶 / 主屏亲盯不挪窗）
    summoned --> watching: 提交下一轮 / 审批完成（延迟 1200ms 可取消退回副屏并还原前序焦点）
    summoned --> snoozed: 缓刑 N 分钟 / 明日再办 / 手动推回副屏对账
    snoozed --> waiting_idle: 缓刑到期（重新经过防社死与防打字缓冲）
    summoned --> [*]: 点击「✅ 收尾归档」
```

### 目录结构

```text
dsh-task-notify-bslab/
├── index.js                         # Host 端总编排控制器与路由/事件注册
├── client.js                        # Client 端三大原生插槽 UI、SSE Store、作战室与跨平台降级
├── cordis.patch.yml                 # 默认插件配置声明
├── package.json                     # DSH 标准插件清单（>=0.2.2-rc.5）
├── lib/
│   ├── state-machine.js             # 纯逻辑督办状态机（多队列、阻塞保护、退避/稳定降级与对账）
│   ├── window-ops.js                # 物理窗口动作协调器（三轨正交代际序号、串行队列与同向合并）
│   ├── window-bridge.js             # macOS 窗口调度桥封装与三态熔断器
│   ├── preview-hud.js               # 主屏原生非抢焦点 HUD 按需守护与防 EPIPE 封装
│   ├── scene-guard.js               # 五道防社死物理护盾纯逻辑引擎
│   ├── external-policy.js           # 外部策略只读联动、优先级调度与拖延反哺信号
│   ├── http-guard.js                # DSH 鉴权守卫、HTTP 方法/Origin 校验与请求体安全读取
│   ├── event-stream.js              # SSE 实时事件流中心（节流、心跳、淘汰与慢客户端背压销毁）
│   ├── persistence.js               # 分级防抖原子写盘、0600 权限与坏文件自动备份自愈
│   ├── metrics.js                   # 纯本地有界防烂尾复盘账本
│   ├── doctor.js                    # 7 项结构化脱敏体检与 Markdown 报告生成
│   ├── slash-command.js             # /focus 全套斜杠命令处理
│   └── host-helpers.js              # 宿主元信息提取与快照比对辅助
├── native/
│   ├── macos-window-bridge.swift    # macOS 窗口跨屏调度、主窗锚定、键鼠空闲与场景探针（Swift 6）
│   └── macos-preview-hud.swift      # macOS 主屏底缘零焦点劫持悬浮 HUD 浮条（Swift 6）
├── scripts/
│   ├── build-bridge.mjs             # 双 Swift 原生工具增量编译脚本
│   └── install-desktop.mjs          # 事务级桌面端安全安装、状态核查与归属校验卸载脚本
└── test/                            # 110 项全链路单元、集成、压测与红队回归测试
```

---

## 五、快速安装与使用（macOS / 桌面端）

### 1. 环境要求
- DeepSeek Harness `>= 0.2.2-rc.5`
- Node.js `>= 20`
- macOS 原生窗口调度与主屏 HUD 需要 Xcode Command Line Tools（`swiftc`）与系统「辅助功能（Accessibility）」权限（非 macOS 或未授权时自动优雅降级为浏览器通知 + 标题闪烁）

### 2. 编译原生组件并安全安装到本地 DSH Profile

```bash
# 编译 macOS 原生窗口调度桥与主屏 HUD（仅 macOS 需要；非 macOS 自动跳过）
npm run build:bridge

# 原子事务安装到 ~/.dsh/profiles/desktop（自动备份原配置、绝不强杀运行中的 DSH）
npm run install:desktop

# 检查挂载与原生二进制状态
npm run status:desktop
```

安装完成后，在合适时机手动重启一次 DeepSeek Harness 即可生效。如需卸载并完整还原原有配置：

```bash
npm run uninstall:desktop
```

> 安全说明：安装脚本采用同目录临时文件原子替换与原子软链更新，失败时自动完整回滚；同日多次安装均生成独立时间戳备份，并默认保留已手动修改过的配置块（如需重置默认配置可追加 `--reset-config`）。

### 3. 首次授权与验证
1. 打开 DSH **设置 → 通用 → 防烂尾·主屏糊脸督办**；
2. 点击 **「请求辅助功能权限」**（仅 macOS 首次需要，授权后即可跨屏调度窗口）；
3. 点击 **「试拉至主屏」** 与 **「试退回副屏」** 验证双屏坐标还原；
4. 进入任意主力任务线程，点击右上角 **「📌 督办」** 开启护航。

---

## 六、斜杠命令与快捷键

### `/focus` 斜杠命令
- `/focus` 或 `/focus toggle`：切换当前线程的督办护航状态
- `/focus pin` / `/focus unpin`：开启或取消当前线程督办
- `/focus summon` / `/focus return`：立即拉至主屏或退回副屏
- `/focus snooze [分钟]`：缓刑指定分钟（默认 5 分钟）
- `/focus tomorrow`：缓刑至次日恢复时刻（默认 09:30）
- `/focus cancel`：取消正在倒计时的自动退回副屏
- `/focus archive`：完成本轮督办并收尾归档
- `/focus status`：查看当前所有督办线程与阶段
- `/focus stats`：输出纯本地防烂尾复盘统计报告
- `/focus doctor`：执行 7 项脱敏健康体检

### 全局快捷键（绝不劫持输入框打字）
- `Esc`：关闭「督办作战室」浮层，或在自动退回倒计时期间撤销即将执行的自动退回（倒计时期间在输入框内同样可用）
- `Alt + Shift + D`：打开 / 关闭「📌 督办作战室」总览浮层
- `Alt + Shift + R`：将当前呈报线程退回副屏
- `Alt + Shift + S`：一键缓刑当前呈报线程
- `Alt + Shift + A`：完成本轮督办并收尾归档当前呈报线程

---

## 七、测试与质量验证

项目内置 **110 项** 自动化测试（覆盖状态机、高频事件防抖压测、SSE 实时流与背压销毁、五道防社死引擎、主屏原生 HUD 协议与 EPIPE 防护、双屏物理对账、HTTP 安全与三态熔断、跨平台降级、脱敏体检、外部策略联动以及 12 项红队并发/事务边界回归）：

```bash
npm test
```

## 八、隐私与安全边界

- **100% 本地运行**：零云端上报、零外部账号、状态与复盘账本仅持久化在 `~/.dsh/focus-summon/state.json`（文件权限自动收敛为 `0600`）。
- **最小权限与强鉴权**：所有 HTTP 与 SSE 路由均受 DSH 原生连接鉴权守卫保护；体检报告采用独立字段白名单脱敏，不泄露真实会话 ID、标题或本地用户路径。
- **不强杀宿主进程**：安装与卸载脚本文明备份并提示手动重启，绝不中断正在进行的 AI 会话。

## 更新日志

### v0.1.5
- 修复标题闪烁期间切换会话导致新页面标题被旧基础标题覆盖的问题，实时跟随宿主标题变更并幂等剥离闪烁前缀。
- 为外部策略与信号文件引入 `mtime + size` 签名缓存，并将状态持久化升级为异步串行合并原子写入，消除调度热路径同步磁盘阻塞。

### v0.1.4
- 翻新中英文说明书，完善插件市场双语简介、检索热词与图标双写元数据。

### v0.1.3
- 保留目标续跑来源与任务错误摘要，提升任务追踪可靠性。
- 修复多项审批待办和长任务通知触发与去重问题。

### v0.1.2
- `guardDshRouteHandler` 优先透传 DSH 0.3.0 peer 鉴权。
- 统一 BSLab 仓库元数据并对齐客户端模块 ID、配置与单元测试至 `dsh-task-notify-bslab`。

## License

[MIT](./LICENSE)
