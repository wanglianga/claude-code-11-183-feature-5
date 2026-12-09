# 林家的私人纪念盒（Private Memorial Box）

用 **React 18 + TypeScript + Vite** 与 **Node.js 22 + Express + TypeScript + PostgreSQL** 交付的私人家庭留言盒。
同一份家庭留言交给甲、乙两个独立会话：两人都能在线阅读，但各自看到**不同的照片子集**；
40 个照片引用权限各异；约 **1.20 MiB** 的原件（MEMBOX 分帧格式：开头说明 + 恰好 80 KiB 常用照片 p01–p06 + 9 段题注）
**只有被主人指派的乙可以下载**；亲友可阅读被授权片段，经**保管人放行**后领取字节一致的原件。

> 本题所有内容（40 张确定性生成的 PNG、1.2 MiB 原件、题注文字、权限矩阵）均由 `server/src/content.ts`
> 确定性生成，无任何外部图片/字体/CDN 依赖；重复生成的原件字节完全相同。

> **feature-5 迭代（2026-12-09）：在同一纪念盒内交付「🧵 回忆对读」模块** ——
> 两位亲友（林晓=甲 `jia`、林宁=乙 `yi`）对争议照片 `ep0001` 的年份各有说法，主人同意收件人
> （推荐 `guest` 周阿姨）把两方原话**并列阅读**。模块含 **800 张照片档案**、争议照片
> **30 对 × 2 方 = 60 段长短不同原话**（59–593 字）、林晓名下 1 条**版次 2 补交更正**
> （初始未送达，切换期间到达，只新增其本人证据）；布局在宽屏左右并排与窄屏上下排列间切换时，
> AnchorKeeper 保证 **400ms 内重定位、原段首行偏移 ≤ 12 CSS px**。真实 Chromium harness
> 连续两轮 **52/52 通过**，详见下方 [第 0 节](#0-回忆对读feature-5-交付) 与 `reports/echo-verification-report.md`。

---

## 0. 回忆对读（feature-5 交付）

### 0.1 题目要求 → 实现/验证对照

| 题目要点 | 实现 | 实测（`tools/echo-verify.mjs`，最终认证轮 2026-12-09 23:04 UTC；22:58 首轮同样 52/52） |
| --- | --- | --- |
| 在纪念盒交付回忆对读，按照片、说话人、版次保存文字 | 新表 `echo_photos / echo_speakers / echo_statements / echo_reflow_events`；文字主键 `uid=es-{a\|b}-{对号}-v{版次}`，外键 `photo_id × speaker_id`，`edition` + `revises_uid` 表达版次；种子幂等写入 | API 核对 800 照片、30 对、60 条 v1、更正 v2；`reports/echo-verification-report.json` |
| 用 800 张照片 | `server/src/echo-content.ts` 确定性生成 `ep0001..ep0800`（元数据 + 同源 PNG，`/api/echo/photos`、`/api/echo/photos/:id/image`）；前端「🖼 800 张照片档案」网格 + 年份/关键词筛选 + 灯箱 | 列表 total=800、ID 连续；画廊冒烟 800 格、首批 12/12 缩略图加载（240px）、灯箱大图 960px |
| 争议照片双方各 30 段长短不同说明 | 30 个同题对（`pair-01..pair-30`），每方 30 段，长度档位 0–3 错落；第 15 对为手工撰写的年份争议核心长文（林晓 496 字、林宁 491 字） | 长度区间 59–593 字；A-15 含「一九九六/丙子」、B-15 含「一九九八/相约一九九八」 |
| 一方补交更正 | 林晓 `es-a-15-v2`（版次 2，修订 `es-a-15-v1`，539 字），种子 `delivered=false`；`POST /api/echo/scenario/deliver-correction` 送达；前端 1s 轮询版本 + 按钮即时送达 | 送达后 version 60→61；重置回 60；幂等 |
| 收件人读到中段时并排改窄屏上下排列 | 第 15/30 对为中段锚点；CSS `grid-template-columns` 在 `≤900px` 媒体查询与 `[data-layout=narrow]` 下变单列（同对 A 上 B 下）；顶栏「自动/并排宽屏/上下窄屏」分段控件 | 真实 `setViewportSize 1280×900 → 390×844`：`data-layout=narrow`、网格 `336px` 单列；手动按钮在 1280 视口强制窄屏为 `1094px` 单列 |
| 展开长说明后再切回宽屏 | 长文默认 6 行截断（`-webkit-line-clamp`），「展开长说明（全文 N 字）」真实点击展开（实测 clamp 6→none、卡片高 858px）；再切回宽屏恢复 `539px 539px` 两列 | 展开后锚点偏移仍 0.43px；切回宽屏独立测量偏移 **0.00px** |
| 两方段落不能因同名误配 | 配对只用稳定 `pairId`，卡片身份只用全局唯一 `uid`/`data-speaker-id`；30 个主题标题两方**刻意同题**；DOM↔API 全量 uid→speaker/column 映射比对 | 60 条 uid 唯一且 uid↔speaker↔pair 零 mismatch；送达后 61 张卡映射零误配；林晓列 31 张、林宁列 30 张 |
| 更正只新增对应说话人证据，不挪动另一方位置 | 更正作为林晓列内**新增版次卡片**（不替换 v1、不进入林宁列）；React 以稳定 key 追加，轮询刷新不重建锚点器；锚点始终钉在 `es-a-15-v1` 首行 | 更正卡渲染于 `spk-linxiao` 列、`spk-linning` 内无该 uid；林宁 pair-15 始终仅 `es-b-15-v1`、全列 30 张；锚点状态仍为 pair-15 |
| 布局切换后 400ms 内可继续定位 | `web/src/echo/anchorKeeper.ts`：Range 取首字行盒顶 → 双 rAF 等提交 → 按视口坐标瞬时滚动补偿迭代收敛；串行链避免并发互踩；RO/resize 合并重锚 | 最终轮真实窄切 **32ms**（自报偏移 0.19px）；真实宽切 **104ms**（偏移 0.00px）；页面内剧本四次重锚 63/306/340/22ms 全部 ok（均 ≤400ms） |
| 回到原段首行偏移 ≤ 12 CSS 像素 | 切换前把锚点首行定位到阅读线 y=212 并记录目标 top；每次切换后用同一 Range 口径独立复测 | 窄屏后 Δ=**0.43px**、展开后 Δ=0.43px、切回宽屏 Δ=**0.00px**（阈值 12px） |
| 让更正恰在切换期间到达 | harness 在窄切 t0 后约 110–120ms 真实点击「模拟更正到达」；页面内剧本在切换后 120ms 送达 | 更正卡片相对切换 t0 渲染偏移 **168ms**（外部 harness）/ **154ms**（自动剧本），均在 400ms 窗口内，事件带 `correctionArrivedDuring` 标记 |
| 核对当前段落和两份原话 | harness 在终态从 DOM `data-echo-body` 与 `/api/echo/dispute` 逐字比对 A/B 第 15 对原话，并校验关键词 | A 496 字、B 491 字 DOM↔API 完全一致；两份文本不同 |
| 记录重排范围与定位等待 | AnchorKeeper 记录每次重锚（trigger/布局/锚点/等待/偏移/补偿滚动）；几何快照 diff 出重排对范围；事件 `POST /api/echo/telemetry` 落 `echo_reflow_events`；页面「🧭 重排范围与定位等待记录」面板 + 报告 JSON/MD + 截图 | 宽度切换当次重排 **30/30 对（1–30）**；累计（含展开/更正）**16/30（15–30）**；遥测 20 行落库，含 wait/offset/布局/范围 |

### 0.2 本地启动（与基线同一套命令，种子会自动追加回声数据）

```bash
cd /workspace/183-feature-5
npm install            # 依赖已用 npmmirror；Node 22.14 预装
npm run build          # server tsc + web tsc/vite（已实际通过）
npm run seed:reset     # 重建库与全部内容（含 800 照片/30 对/更正初始未送达）
npm start              # http://127.0.0.1:4000 （同源托管 web/dist 与 /api）
```

开发热更新：`npm run dev:server`（:4000）+ `npm run dev:web`（:5173，/api 代理 :4000）。
Docker 一键启动不变：`docker compose up --build`（Dockerfile 全量 COPY `server/`、`web/`，入口 `seed.js` 会自动建回声表并写入夹具；本验证容器无 Docker daemon，故未实际构建镜像，结论仅覆盖裸机 Node 直跑）。

### 0.3 测试账号与对读角色

| 账号 | 密码 | 在回忆对读中的角色 |
| --- | --- | --- |
| `guest` | `guest123` | **收件人 周阿姨**（推荐用它验收；任意登录账号均可打开对读） |
| `jia` | `jia123` | 说话人 **林晓（甲）**，`spk-linxiao`：初版称 1996 年，补交版次 2 更正（1997 丁丑） |
| `yi` | `yi123` | 说话人 **林宁（乙）**，`spk-linning`：坚持 1998 年，30 段原话与版次始终不动 |
| `owner` | `owner123` | 主人 林慧兰（同意并列阅读；也可用其会话查看） |

手工验收路径：登录 `guest` → 顶部「🧵 回忆对读」（或直接访问 `http://127.0.0.1:4000/#echo`）
→ 滚动/点击「◎ 回到中段第 15 对」→ 用布局分段控件或把窗口拖到 ≤900px 观察并排→上下排列
→ 点「📨 模拟更正到达」观察金色版次 2 只出现在林晓列 → 点林晓长文「展开长说明」→ 切回宽屏，
查看底部「重排范围与定位等待记录」表与 `window.__ECHO__.getReport()`。
免人工剧本：登录后打开 `http://127.0.0.1:4000/?echoScenario=1#echo`，页面自动执行完整时序并在根节点
写入 `data-echo-scenario-state="done-pass"`。

### 0.4 本题自动化验证（实际执行结果）

```bash
npm run verify:echo       # = node tools/echo-verify.mjs（自动 seed --reset、:4012 起服、Playwright 真实 Chromium）
# 或 npm run verify:echo:all（先 npm run build）
```

- 结果（2026-12-09，Node v22.14.0 / Linux / Playwright 1.65.1 + Chromium 159）：连续两轮
  **52/52 检查通过，退出码 0**；`reports/echo-verification-report.{json,md}` 为 23:04 最终认证轮
  （窄切 32ms/0.19px、宽切 104ms/0.00px、首行偏移最大 0.43px、更正 168ms 到达、重排 30/30 对），
  另有截图 `echo-1-narrow-correction.png`、`echo-2-wide-restored.png`、`echo-3-autorun-report.png`、`echo-server.log`。
- 浏览器环境复用容器预装的全局 Playwright（`/opt/node-22/lib/node_modules/playwright`，浏览器在
  `/home/node/.cache/ms-playwright`，含文泉驿中文字体）；若在其他环境运行，需
  `npm i -D playwright@1.65.1 && npx playwright install chromium`（harness 会依次尝试项目依赖与全局路径）。
- 附加画廊/手动切换冒烟（临时脚本，9/9 通过，截图 `reports/echo-4-gallery-smoke.png`）：
  800 格渲染与图片加载、搜索过滤、灯箱、手动窄/宽按钮重锚（偏移 -0.16/0.00px）、无页面错误。
- 基线回归：同一轮工作后重跑 `npm run verify`（2026-12-09 22:59 UTC）仍为 **87/87 检查、授权矩阵 240/240**，
  既有 40 照片/原件/权限/撤回/放行能力不受影响（报告已刷新为 `reports/verification-report.md`）。

### 0.5 新增 API（均需登录，Cookie 会话；前缀 `/api/echo`）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/echo/meta` | 规模、锚点对号、900px 断点、400ms/12px 阈值、两位说话人、更正目标 |
| `GET /api/echo/photos` | 800 张照片轻量 DTO（含同源 thumb/large URL） |
| `GET /api/echo/photos/:id/image?size=thumb\|large` | 确定性 PNG（240×180 / 960×720，内存缓存），登录可访问 |
| `GET /api/echo/dispute` | 争议 bundle：照片、说话人、30 对（仅含已送达版次）、更正 DTO/状态、version（60/61） |
| `GET /api/echo/dispute/version` | 轻量轮询：`{version, correctionDelivered, correctionDeliveredAt}` |
| `POST /api/echo/scenario/deliver-correction` | 送达林晓版次 2（幂等），返回更正 DTO |
| `POST /api/echo/scenario/reset` | 收回更正为 pending（重复剧本用） |
| `POST /api/echo/telemetry` / `GET /api/echo/telemetry` | 重排/定位事件写入 `echo_reflow_events` / 最近记录 |

前端核验钩子：页面挂载后暴露 `window.__ECHO__`（`getState/getReport/getEvents/measureAnchor/
snapshotGeometry/prepareAnchor/setLayout/deliverCorrection/resetCorrection/runScenario/flushTelemetry`），
所有关键 DOM 带 `data-echo-*` 稳定属性，便于外部浏览器核验脚本直接驱动与测量。

---

## 1. 需求与实现对照

| 题目要求 | 实现与验证位置 |
| --- | --- |
| React + TypeScript + Node.js 交付 | `web/`（React+TS+Vite）、`server/`（Express+TS，编译到 `server/dist`） |
| 主人指派 | 主人控制台「原件领取指派」开关 + 40 引用 × 甲/乙/访客可见性矩阵（`PUT /api/admin/grants`、`PUT /api/admin/original-entitlements`） |
| 保管人放行 | 保管人控制台审批亲友申请，签发 30 分钟有效原件授权（`/api/access-requests/requests/:id/approve`） |
| 亲友阅读或领取原件 | `guest` 账号；受限阅读 + 申请 → 放行 → 下载；harness S3 全流程验证 |
| 甲、乙从独立新会话进入 | 5 个独立账号、不透明随机会话 token（库内仅存 SHA-256）、HttpOnly Cookie；harness 使用 6 个独立 Cookie 罐 |
| 6 Mbps、80 ms 下 1 秒内看到开头和首个获准引用 | `tools/throttle-proxy.mjs` 逐请求加 80 ms RTT + 令牌桶 6 Mbps 整形；实测甲 **214 ms**、乙 **204 ms**（阈值 1000 ms） |
| 点开首图前发布正文+媒体总响应体 ≤ 256 KiB | 首屏仅 `GET /api/reader/init`（约 6.3 KiB JSON）+ p01 缩略图（1.5 KiB）；实测 **7.67 KiB**；含全部 6 张常用缩略图的保守上界 **17.49 KiB** |
| 主人阅读中撤回中段引用，其他正文/照片仍可读 | 撤回 p20（甲连续翻到 seg-4 前）与 p24（乙只读片段后）；撤回后媒体请求实时 403，同段 p21 等仍 200；前端 5 s 同步轮询即时更新 |
| 连续翻到底 / 只读获准片段后领取原件两种会话 | harness S1（甲翻完 10 段 + 全矩阵）与 S2（乙只读开篇+seg-1 即下载）分别验证撤回与原件权限 |
| 乙下载原字节一致 | 乙下载 1,258,291 B，与 `data/lin-family-letter-original.membox` **逐字节相同**，SHA-256 `4c5e5d08…751d` 一致；放行后的 guest 同样一致 |
| 甲不能取得原件 | 甲 `GET /api/media/original` 始终 **403**（含申请被保管人拒绝后） |
| 访客拿不到未授权地址 | 未授权/撤回引用的 DTO 只含 `{id,seq,status}`，**不含任何 URL**；索引不预发后续段落地址；240 项媒体直连矩阵全部符合预期；匿名一律 401 |
| 记录首屏/首图/后续阅读各阶段响应量 | `reports/verification-report.md` 第 3 节（按会话×阶段的请求数与字节）；应用内「📊 响应量观测」面板（`GET /api/admin/metrics`，内存环形 + `request_metrics` 表） |
| 受控内容不得触发未许可动作或请求 | 留言全部以 React 文本节点渲染（无 `dangerouslySetInnerHTML`）；所有媒体 URL 由服务端签发为同源 `/api/media/...`；CSP `default-src 'self'; object-src 'none'`；harness 扫描全部响应载荷无外部 URL；前端无外部资源 |

---

## 2. 目录结构

```
/workspace/183-feature-5
├── Dockerfile                # 多阶段构建（node:22-bookworm-slim），一键镜像
├── docker-compose.yml        # app + postgres:18-alpine（带健康检查与数据卷）
├── .dockerignore
├── .env.example              # 本地开发环境变量（默认指向容器自带 PostgreSQL ccdev）
├── package.json              # 根脚本：build / seed / start / verify / verify:echo
├── server/                   # Node.js + Express + TypeScript 后端
│   ├── src/
│   │   ├── content.ts        # 确定性内容生成：PNG 编码器、40 照片、1.2MiB MEMBOX 原件
│   │   ├── echo-content.ts   # 回忆对读夹具：800 照片、30 对×2 原话、版次2更正、回声 PNG
│   │   ├── config.ts / db.ts / auth.ts / permissions.ts / metrics.ts
│   │   ├── seed.ts           # 迁移 + 种子（--reset 清空重建；含 echo 表与夹具）
│   │   ├── app.ts / index.ts
│   │   └── routes/           # auth / reader / media / access / admin / echo（回忆对读 API）
│   └── tsconfig.json
├── web/                      # React 18 + TypeScript + Vite 前端
│   ├── index.html
│   ├── vite.config.ts
│   └── src/                  # App / api / styles / components(Login, Reader, Lightbox,
│                             #   OwnerConsole, KeeperConsole, MetricsPanel)
│   │   └── echo/             # 回忆对读：EchoReader / EchoGallery / echoApi /
│                             #   anchorKeeper（重锚）/ scenario（核验剧本）/ echo.css
├── tools/
│   ├── throttle-proxy.mjs    # 6 Mbps / 80 ms 链路仿真代理
│   ├── verify.mjs            # 基线端到端验证 harness（87 项 + 240 矩阵，产出 reports/）
│   └── echo-verify.mjs      # 回忆对读 Playwright 真实浏览器 harness（52 项，产出 echo-* 报告/截图）
├── data/                     # 种子生成（运行时/卷）：原件、manifest、photos/*.png
└── reports/                  # 验证产物：verification-report.*、echo-verification-report.*、截图、server.log
```

---

## 3. 本地启动（裸机，使用容器预装运行时）

当前隔离容器已预装 Node 22.14（`/opt/node-22/bin/node`，默认 PATH 已指向）与 PostgreSQL 18.1
（`127.0.0.1:5432`，库/用户/密码均为 `ccdev`，已在运行）。Redis 本项目不需要。

```bash
cd /workspace/183-feature-5

# 1) 安装依赖（npm 已配置 npmmirror）
npm install

# 2) 构建后端与前端（服务端 tsc；前端 tsc 类型检查 + vite 产物到 web/dist）
npm run build

# 3) 初始化数据库并生成内容（首次或想回到干净演示状态时执行；幂等）
npm run seed:reset
#    输出应包含：原件 1258291 字节 (1.200 MiB)、常用区 81920 字节 (80.0 KiB)

# 4) 启动服务（同时同源托管 web/dist 与 /api）
npm start
#    → 打开 http://127.0.0.1:4000
```

可选：复制 `.env.example` 为 `.env` 调整 `PORT / DATABASE_URL / DATA_DIR`（默认值即可直接运行）。

开发模式（前后端热更新，两个终端）：

```bash
npm run dev:server   # tsx watch 运行 API（:4000）
npm run dev:web      # Vite 开发服务器（:5173，/api 代理到 :4000）
```

### 测试账号（密码均与用户名同名加 `123`）

| 账号 | 密码 | 角色 | 权限要点 |
| --- | --- | --- | --- |
| `owner` | `owner123` | 主人 林慧兰 | 全部阅读；指派/取消照片可见性与原件权；撤回/恢复引用；查看响应量指标 |
| `keeper` | `keeper123` | 保管人 林建 | 阅读全部未撤回照片；审批/拒绝亲友原件申请（放行签发 30 分钟授权） |
| `jia` | `jia123` | **甲 · 林晓** | 独立会话；可见 27 张照片（与乙不同）；**无原件权**；可提交领取申请 |
| `yi` | `yi123` | **乙 · 林宁** | 独立会话；可见 28 张照片（另一组）；**被主人指派可直接下载原件** |
| `guest` | `guest123` | 亲友 周阿姨 | 可见 18 张（含常用区）；无原件权；可申请，经保管人放行后下载 |

> 建议用两个浏览器/两个无痕窗口分别登录 `jia` 与 `yi`，模拟“甲乙从独立新会话进入”；
> 主人可在 `owner` 会话的「主人指派 / 撤回」页撤回 `p20`（第四段）或 `p24`（第五段），
> 阅读页每 5 秒同步一次撤回状态。

---

## 4. 一键 Docker / Compose 启动

```bash
cd /workspace/183-feature-5
docker compose up --build
# 首次会构建镜像、启动 postgres:18-alpine（健康检查通过后 app 才启动），
# app 容器入口自动执行 seed（建表 + 生成内容 + 写入账号/权限），然后监听 :4000。
# 打开 http://localhost:4000 ，使用上表账号登录。
docker compose down          # 停止
docker compose down -v       # 同时删除 Postgres 与 data 卷（彻底重置）
```

- `Dockerfile` 为多阶段构建：构建阶段 `npm ci` 全量依赖并 `npm run build`；运行阶段仅 `npm ci --omit=dev`，
  复制 `server/dist` 与 `web/dist`，基础镜像 `node:22-bookworm-slim`（纯 JS 依赖，无需原生编译）。
- `docker-compose.yml` 提供 `db`（PostgreSQL 18，`ccdev/ccdev/ccdev`，带 healthcheck 与 `memorial_pgdata` 卷）
  与 `app`（`memorial_data` 卷挂载 `/app/data` 保存原件/照片/清单）。
- 构建源默认使用 `https://registry.npmmirror.com`，可用 `--build-arg NPM_REGISTRY=...` 覆盖。

> 说明：本次交付所在的验证容器内**没有 Docker CLI 与 daemon**（`/var/run/docker.sock` 不存在），
> 因此镜像未在该容器内实际构建；上述 Compose/Dockerfile 按同一套 `npm run build` + `seed.js` + `index.js`
> 入口编写，而全部功能与性能/安全结论均由第 5 节的 Node 直跑 harness 实际执行得出。

---

## 5. 验证方式与本次真实结果

### 5.1 自动化端到端验证（推荐复现）

```bash
npm run verify:all     # = npm run build && node tools/verify.mjs
# 或已构建后：npm run verify
```

> **回忆对读（feature-5）的浏览器验证见第 0.4 节**：`npm run verify:echo`
> （Playwright 真实 Chromium + 真实视口切换，52/52 通过；报告 `reports/echo-verification-report.md`）。
> 2026-12-09 同日回归本基线 `npm run verify` 仍为 87/87、矩阵 240/240。

`tools/verify.mjs` 会：

1. 执行 `node server/dist/seed.js --reset` 清空并重建数据库与内容；
2. 在 `:4010` 启动被测服务器、在 `:4011` 启动 `tools/throttle-proxy.mjs`
   （**6 Mbps = 750 000 B/s 令牌桶整形 + 每请求 80 ms RTT 时延**）；
3. 用 6 个独立 Cookie 客户端（anon/owner/keeper/jia/yi/guest/shell）跑完三类会话与全部安全矩阵；
4. 写出 **`reports/verification-report.json`**（机器可读）与 **`reports/verification-report.md`**（人读），
   服务日志在 `reports/server.log`；任一检查失败退出码为 1。

### 5.2 本次实际执行结果（2026-12-09，Node v22.14.0 / Linux / PostgreSQL 18.1）

命令 `npm run verify:all` 退出码 **0**：

- **检查项 87/87 全部通过；40 照片 × 6 会话媒体直连授权矩阵 240/240 符合预期。**
- 内容夹具：原件 **1,258,291 B = 1.200 MiB**；常用照片区 p01–p06 主图合计 **81,920 B = 80.00 KiB**；
  原件 SHA-256 `4c5e5d08f645664501d2b3723bd48a0347e16d32ed06e360e963102a6e86751d`。
- 性能闸门（仿真链路实测墙钟，顺序请求、保守口径）：

| 会话 | 首屏（init + p01 缩略图）墙钟 | 首屏内容响应体 | 首图 p01 full |
| --- | ---: | ---: | ---: |
| 甲（jia，连续翻到底会话） | **214 ms**（阈值 1000 ms） | **7,855 B = 7.67 KiB**（闸门 256 KiB） | 13,600 B / 95 ms |
| 乙（yi，只读片段后领取） | **204 ms** | **7,859 B = 7.67 KiB** | 13,600 B / 96 ms |

  保守上界（init + 全部 6 张常用缩略图）甲为 17,910 B = 17.49 KiB，仍远低于 256 KiB。
  应用外壳（HTML+JS+CSS）合计 195,464 B = 190.88 KiB（gzip 后 JS 约 57 KiB），仅作冷加载参考，
  不计入题目规定的「发布正文+媒体」闸门；外壳冷加载墙钟 266 ms。
- 后续阅读响应量（harness 实测，详见报告第 3 节）：
  - 甲连续翻完 10 段：`jia :: reading` 34 个请求合计 **59,567 B = 58.17 KiB**（分段 JSON + 各获准缩略图）；
  - 乙只读开篇 + seg-1 片段：`yi :: reading` 6 个请求合计 **43,287 B = 42.27 KiB**（含 seg-1 获准缩略图、p23 缩略与 p26 大图核对请求）；
  - 原件下载阶段：乙与放行后的 guest 各 1 次 **1,258,291 B（1,228.80 KiB）**，乙下载墙钟 784 ms（经 6 Mbps 整形）。
- 撤回与权限：
  - 甲阅读中途 owner 撤回 `p20` → 同步接口返回 `["p20"]`；seg-4 中 p20 为 `revoked` 且无 URL，
    同段 p21（甲有权）仍签发地址、p19（甲无权）保持 `locked`；甲直连 p20 thumb/full 均 **403**；甲原件 **403**。
  - 乙只读片段期间 owner 撤回 `p24` → 乙同步获知 `["p20","p24"]`；乙直连 p24 **403**；p23 缩略、p26 大图仍 **200**。
  - 乙下载原件与种子文件 **逐字节一致**且 SHA-256 相同；guest 经 keeper 放行后下载同样逐字节一致。
  - guest 放行前原件 403、直连未授权 p11 为 403、越权调用审批 403；甲的申请被 keeper 拒绝后原件仍 403。
  - 匿名访问 init/媒体/原件/管理/申请列表均 **401**；全部客户端响应载荷扫描**无任何 `http(s)://` 外部地址**；
    服务端与页面均下发严格 CSP。

### 5.3 手工验证要点

1. 分别用 `jia/jia123`、`yi/yi123` 在两个独立浏览器会话登录：首屏应在约 0.2–0.3 s（本机）出现开篇与 p01；
   目录芯片中两人绿色编号集合不同。
2. `owner` 登录 →「主人指派 / 撤回」→ 撤回 `#20`；回到甲的阅读页，最多 5 s 出现撤回提示，p20 卡片变为撤回占位，
   同段其他照片可正常点开；乙的「领取原件」始终可下载且页面显示 SHA-256 校验通过。
3. `guest` 登录 → 阅读页底部「申请领取原件」→ `keeper` 登录「保管人放行」→ 回到 guest 页（8 s 内自动刷新）出现领取按钮，
   下载文件大小 1,258,291 B；可用 `sha256sum data/lin-family-letter-original.membox` 与页面/报告哈希比对。
4. 不登录直接访问 `http://127.0.0.1:4000/api/media/original` 应返回 401；用甲会话访问应返回 403。

---

## 6. API 概览（同源 `/api`，Cookie 会话或 `Authorization: Bearer <token>`）

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /api/auth/login` / `POST /api/auth/logout` / `GET /api/auth/me` | 公开/登录 | 登录下发 `mb_session` HttpOnly Cookie |
| `GET /api/reader/init` | 登录 | 首屏：开篇段 + 40 引用状态索引（不预发后续段 URL）+ 首个获准引用 + 权限 |
| `GET /api/reader/segments/:ord` | 登录 | 逐段题注与该段照片 DTO（仅 granted 含 URL） |
| `GET /api/reader/sync` | 登录 | 轻量撤回同步：`{contentVersion, revokedIds}` |
| `GET /api/media/photos/:id/thumb|full` | 登录 + 实时授权 | 每次查库判定 grant/撤回；撤回即时失效 |
| `GET /api/media/original/meta` / `GET /api/media/original` | 原件权 | owner / `original_entitlements`（种子仅 yi）/ 有效期内 `original_releases` |
| `POST /api/access-requests/requests`、`GET .../mine` | 登录 | 亲友申请与我的状态 |
| `GET /api/access-requests/requests`、`POST .../:id/approve|reject` | owner/keeper | 保管人放行（签发 30 分钟授权）/拒绝 |
| `GET /api/admin/state`、`PUT /api/admin/grants`、`PUT /api/admin/original-entitlements` | owner | 指派矩阵与原件权 |
| `POST /api/admin/photos/:id/revoke|restore` | owner | 撤回/恢复引用（写 `revoked_at/revoke_reason`） |
| `GET /api/admin/metrics`、`/api/admin/overview` | owner | 阶段/路由响应量聚合与计数 |
| `GET /api/health` | 公开 | 健康检查 |

权限模型要点：照片可见性 = 非撤回 且（owner/keeper 角色 或 `grants.can_view=true`）；
撤回对除 owner 外所有角色即时生效（owner 在控制台仍可查看/恢复）。原件下载权与单图授权相互独立，
且**不随照片撤回改变原件字节**——原件是主人交付的不可变 master，题目要求的字节一致核对针对该文件。

## 7. 技术与工程说明

- **数据持久化**：PostgreSQL（users/boxes/segments/photos/grants/original_entitlements/sessions/
  access_requests/original_releases/request_metrics）；会话 token 仅存 SHA-256；密码使用 Node `scrypt` + 随机盐。
- **内容生成**：自实现 PNG 编码器（CRC、自适应 5 种行滤波、zlib），插画由确定性 PRNG + 矢量图元绘制；
  MEMBOX 为 `MAGIC + TLV 分帧（meta/text/image/pad）`；常用 6 图经私有 `mxPd` 块精确对齐到 80 KiB，
  其余 34 图分摊总差额，使原件恰好 1,258,291 B。
- **性能设计**：首屏不加载任何图片字节以外的媒体；缩略图单张约 1.6–2.5 KiB、`loading="lazy"`；
  段落无限滚动按需请求；接口响应均为小 JSON；服务端不启用压缩以保证响应体计量与字节核对清晰。
- **安全**：HttpOnly/SameSite=Lax 会话 Cookie；统一 CSP、`X-Content-Type-Options: nosniff`、
  `X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: no-referrer`、Permissions-Policy；
  所有授权在服务端逐请求判定；前端不使用任何 HTML 注入与外部源。
- **验证产物**：`reports/verification-report.md` 为本次真实执行结果；重新运行 `npm run verify` 会 reset 数据并刷新报告。
