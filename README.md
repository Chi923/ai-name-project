# AI 起名应用（Vercel + 火山方舟 + Supabase）

输入姓氏与需求，调用豆包 `doubao-seed-2-1-lite-260915`（Responses API）**SSE 流式**返回 3 组名字与寓意，生成结束后把「用户需求 + 方案 + 模型」写入 Supabase。

## 文件结构

```
.
├── api/
│   └── name.js        # 唯一后端接口：调方舟流式生成 + 落库
├── index.html         # 前端页面（Vercel 静态托管）
├── server.js          # 本地开发服务器（零依赖，复现静态+函数路由）
├── package.json       # 依赖与脚本（ESM）
├── vercel.json        # 函数超时 / 内存
├── supabase.sql       # 建表 + RLS 策略，可直接粘贴执行
├── .env / .env.example # 环境变量（.env 不入库）
└── .gitignore
```

## 一、准备依赖服务

### 1. Supabase

1. 新建项目，进入 **SQL Editor → New query**；
2. 粘贴 `supabase.sql` 全文，点 **Run**（可重复执行）；
3. 在 **Project Settings** 里取两个值：
   - `Data API → Project URL`，形如 `https://xxxx.supabase.co` → 填 `SUPABASE_URL`
   - `API Keys → anon / publishable key` → 填 `SUPABASE_ANON_KEY`

> anon key 走 RLS，所以 `supabase.sql` 里给 `anon` 开了 **insert 策略**（只写不读）。
> 如果你拿到了 `service_role` key，填 `SUPABASE_SERVICE_ROLE_KEY` 即可绕过 RLS，无需该策略。

### 2. 火山方舟

1. 控制台 → **API Key 管理** → 创建 Key → 填 `DOUBAO_API_KEY`；
2. 在开通管理里勾选模型 `doubao-seed-2-1-lite-260915`。

## 二、本地跑通

```bash
cd ai-naming-app
npm install
# 编辑 .env，填入 SUPABASE_URL / SUPABASE_ANON_KEY / DOUBAO_API_KEY

npm run dev            # 方式一：纯 Node，零登录，等价于 Vercel 的静态+函数路由
# 或
npm run dev:vercel     # 方式二：vercel dev --local -y（本地模式，无需 link 项目）
```

两种方式都监听 `http://localhost:3000`（可用 `PORT=3100 npm run dev` 改端口）。

> 注意：`vercel dev` 会检查 `package.json` 的 `dev` 脚本，若该脚本本身叫 `vercel dev` 会报
> `DEV_RECURSIVE_INVOCATION`。本项目的 `dev` 指向 `node server.js`，`dev:vercel` 才是 CLI，故不会递归。

打开 `http://localhost:3000`，点「开始生成」，应看到逐字出现 3 组方案，底部显示「存储：已入库 #xxxxxxxx」。

命令行验证流式：

```bash
curl -N -X POST http://localhost:3000/api/name \
  -H "Content-Type: application/json" \
  -d '{"surname":"林","gender":"女孩","style":"清雅古典","requirement":"希望名字里有水与月的意象"}'
```

## 三、部署到 Vercel

```bash
npx vercel --prod
```

**Settings → Environment Variables** 添加（Production / Preview 都勾）：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `SUPABASE_URL` | ✅ | `https://xxxx.supabase.co` |
| `SUPABASE_ANON_KEY` | ✅ | anon / publishable key，仅服务端使用 |
| `DOUBAO_API_KEY` | ✅ | 方舟 API Key（兼容旧名 `ARK_API_KEY`） |
| `SUPABASE_SERVICE_ROLE_KEY` | ⬜ | 有则优先使用，绕过 RLS |
| `ARK_MODEL` | ⬜ | 默认 `doubao-seed-2-1-lite-260915` |
| `DOUBAO_THINKING` | ⬜ | `disabled`（默认）/ `auto` / `enabled` |
| `ARK_WEB_SEARCH` | ⬜ | 默认 `false`，需先在方舟控制台开通插件 |
| `SUPABASE_TABLE` | ⬜ | 默认 `naming_records` |

改完变量必须 **Redeploy** 才生效。


### 部署后根路径 404 怎么排查

Vercel 把项目识别成 **Node.js** 框架（`framework: node`）时，会去找 Node 服务入口，而不是把根目录当静态站点输出，于是 `index.html` 不生效、首页返回 `Not Found`。

正确配置（Project → Settings → Build and Deployment）：

| 项 | 值 |
| --- | --- |
| Framework Preset | **Other** |
| Root Directory | 留空 |
| Build Command | 留空（覆盖开关要关掉） |
| Output Directory | 留空 |
| Install Command | 默认 `npm install` |

改完必须 **Redeploy**（改配置不会自动应用到已有部署）。判断依据：`vercel project inspect` 或 API 里 `framework` 字段应为 `null`。

## 四、接口说明

`POST /api/name`

```json
{ "surname": "林", "gender": "女孩", "style": "清雅古典", "requirement": "希望有山水意象" }
```

响应 `text/event-stream`，事件顺序：

| event | data | 说明 |
| --- | --- | --- |
| `start` | `{model, webSearch, at}` | 连接建立 |
| `delta` | `{text}` | 增量文本 |
| `status` | `{stage, message}` | 阶段提示（如"正在写入数据库"） |
| `done` | `{saved, recordId, model, chars, durationMs, usage}` | 结束 + 入库结果（`recordId` 为 uuid） |
| `error` | `{message}` | 异常信息 |

`GET /api/name` 返回服务信息与当前模型，可用于健康检查。

## 五、实现要点

- **密钥零硬编码**：`DOUBAO_API_KEY`、`SUPABASE_ANON_KEY` 只从 `process.env` 读，源码无明文；`.env` 已被 `.gitignore` 忽略。
- **双密钥兼容**：`DOUBAO_API_KEY` 优先、`ARK_API_KEY` 兜底；`SUPABASE_SERVICE_ROLE_KEY` 优先、`SUPABASE_ANON_KEY` 兜底。
- **anon key 也能落库**：不再用 `.select('id').single()` 回读自增 id（anon 无 select 权限会失败），改为服务端 `crypto.randomUUID()` 生成 `request_id` 直接 insert，写入成功即返回该 uuid。
- **思考模式默认关闭**：实测同一提示词，`thinking=disabled` 首字约 1s、全文约 10~14s；默认的思考模式首字要 48s，带 web_search 时首字 195s，远超 Vercel 60s 上限，所以默认 `DOUBAO_THINKING=disabled`。
- **联网检索默认关闭**：需要时设 `ARK_WEB_SEARCH=true`，但必须先在方舟控制台开通该插件。未开通时方舟仍回 HTTP 200，却在 SSE 流里下发 `error` 事件——程序会识别该事件并在未输出正文时自动去掉 `tools` 重跑，不会整单失败。
- **过滤思考流**：Seed 系列会把 reasoning 摘要也按 `*.delta` 流式吐出，代码只认 `response.output_text.delta`，避免把"思考过程"当起名结果展示。
- **流式不被缓冲**：`Cache-Control: no-cache, no-transform` + `X-Accel-Buffering: no`，每 15s 发 `: ping` 心跳，函数 `maxDuration: 60`。
- **落库只做一次**：等模型输出结束才 insert；入库失败不吞掉已生成内容，`done` 会带 `warning`，并针对 anon 场景提示检查 RLS 策略。
- **前端安全渲染**：先 HTML 转义再套 Markdown 标签，防注入。
