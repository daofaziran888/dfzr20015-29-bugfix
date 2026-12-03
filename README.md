# 田间巡检记录助手

农技员在田间进行作物长势巡检、病虫害调查和农事记录，支持离线拍摄、GPS定位标记和恢复草稿，返回工作站后同步上传巡检成果。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 地块档案 | `plot` | 地块 | 地块编号、种植作物、播种日期 |
| 田间巡检 | `inspection` | 巡检记录 | 巡检日期、作物阶段、长势评分 |
| 病虫害记录 | `pest` | 虫害记录 | 发现日期、病虫种类、发生程度 |
| 植保措施 | `treatment` | 防治记录 | 药剂名称、施药用量、施用日期 |
| 施肥管理 | `fertilizer` | 施肥记录 | 肥料名称、施肥方式、用量公斤 |
| 灌溉记录 | `irrigation` | 浇灌记录 | 灌溉方式、水量立方、灌溉日期 |
| 生长监测 | `growth` | 监测数据 | 株高厘米、叶片数量、果穗状态 |
| 播种记录 | `sowing` | 播种档案 | 种子品种、播种方式、播种密度 |
| 土壤检测 | `soil` | 检测报告 | 取样地点、pH值、有机质 |
| 收割测产 | `harvest` | 测产记录 | 地块编号、理论亩产、实际亩产 |
| 离线草稿 | `draft` | 草稿箱 | 草稿类型、创建时间、最后编辑 |
| 同步队列 | `sync_queue` | 待同步 | 记录类型、数据大小、创建时间 |
| 设备管理 | `equipment` | 设备档案 | 设备名称、设备型号、购置日期 |
| 任务派发 | `task_assign` | 巡检任务 | 任务内容、执行人员、截止日期 |
| GPS标点 | `marker` | 坐标标记 | 经度坐标、纬度坐标、标记描述 |
| 影像相册 | `photo_album` | 照片记录 | 拍摄时间、拍摄地点、影像描述 |
| 总结报告 | `report` | 巡检报告 | 报告周期、覆盖地块、问题汇总 |
| 离线缓存 | `offline_cache` | 缓存数据 | 数据模块、缓存时间、数据大小 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `field-patrol:entries` 这一项，或调用 `resetModule(模块)`。

## 离线队列与生效回执

- 离线时执行的动作（登记、状态流转、字段校正、删除）通过
  `frontend/src/services/sync-service.ts` 的 `queueOfflineAction` 排入 IndexedDB 队列，
  同时记录操作前的档案原状（baseline）和离线时想要达到的目标（expected）。
- 同步、续办时逐笔真正写档案，并且只有档案确实发生了对应改动才标记为已同步；
  档案不存在、动作被拦截或状态没落到目标时，队列项保留并带 `lastError`。
- 同一笔离线操作重放时先比对档案现状：已经落地就直接结清，不会再次改动，
  也不会顺带改动同模块的其他地块。
- 地块档案页可点「核对档案实际回执」，按档案现状判断某笔操作是否生效；
  核对不通过的仍留在同步页待续办，回执里写明是哪张档案、做了什么操作、
  目标与现状的差别。同步页进入时会先自动核对，再列出没办完的项目。

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。
