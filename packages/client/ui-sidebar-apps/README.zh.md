---
description: "右侧栏「应用」标签页：用户观察模型所运行程序与网页的窗口——实时画面、操作日志、接管、显示标签页、停止（fork 新增）"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-sidebar-apps

[English](README.md) | 中文

## 概述

每个会话一个右侧栏标签页，展示模型正在运行的内容：每个目标一个标签片，所选目标的实时画面（每秒约 4 帧，用户交互时更快，且仅在标签页打开时运行）、操作日志，以及用户自己的按钮——窗口的**接管**与**交还**、网页的**显示标签页**、一切目标的**停止**。模型在屏幕上的会话里首次启动某样东西时，标签页自动打开；用户关闭后保持关闭。

## 目录

- [使用此包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

与其他客户端插件一同挂载。它需要 `slots`、`locale`、`sidebarRight`、`sidebarRightTabs` 与 `remote` 服务，并自行挂载 `@deepseek-ai/dsh-app-runner/remote` 的 `appRunner` 远程。宿主侧是 `@deepseek-ai/dsh-app-runner`；本系统没有驱动时，面板显示宿主给出的不可用原因。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现内部——点击展开</summary>

| 源码 | 职责 |
|---|---|
| `src/client/index.ts` | 标签页类型、插槽、远程挂载与自动打开规则。 |
| `src/client/model.ts` | 面板状态：状态与画面轮询、目标选择、用户的操作。 |
| `src/client/AppsBody.tsx` | 目标条、转发指针与按键的实时画面、日志、按钮。 |
| `src/client/AppsTitle.tsx` | 标签页标题。 |
| `src/client/locales.ts` | 八种语言的文案。 |

画面节奏为安静时每秒 4 帧、用户交互时约 12 帧，且循环只在正文挂载期间运行——关闭的标签页不做任何轮询。指针与滚轮事件按渲染画面到目标像素的比例缩放后转发。

</details>

-----

<a id="model-experience"></a>
## 模型体验

### 用户的观察面

#### 模型看到什么

本包自身不产生任何模型可见的内容：不注册工具、不注入提示段、不挂请求监听。它的按钮与转发输入调用宿主包（`@deepseek-ai/dsh-app-runner`）的 `appRunner` 远程，一切模型可见之物都归宿主所有——即七个 `app_*` 工具及其观察结果。打开标签页、接管窗口、显示标签页、停止目标都是用户的操作，不出现在任何模型面上；模型只会在自己的下一次观察里看到目标消失。

#### Token 影响

自身为零——轮询、渲染与操作日志都在浏览器本地。本包不给任何请求带来系统提示段、工具模式或常驻指令。

#### KV 缓存影响

无；本包既不组装也不发送提供方请求。模型的应用工作所涉前缀缓存后果归宿主包的工具所有。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 实时画面是每次轮询一张 PNG，不是流：快节奏游玩需要宿主的桌面模式，而非本面板。
- 在实时画面里键入的键以转发键事件送达焦点视图；没有剪贴板同步、拖拽或悬停。
- 标签页只为屏幕上的会话自动打开；后台会话的变化等用户看过去再说。

<a id="dev-note"></a>
### 开发备注

Fork 新增（FORK.md §1）。`packages/api/remotes/src/remote-events.ts` 的 `apps/changed` 转发条目是本面板需要的唯一上游文件改动（连同拉入该编译面的 app-runner 类型与 liveshare 端点分类，均记录于 FORK.md §2）。
