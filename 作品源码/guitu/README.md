# 归途雷达 · 开发者说明（V3）

> Python 3.11+ 标准库服务与原生 JavaScript 页面。源码目录为 anbu。打包路径为 形式B-归途雷达-作品/作品源码/guitu。V3.0.0 已部署，GET /api/health 返回 version=3.0.0。配置文件、运行状态、访客会话和日志不属于提交内容。

## 页面与闭环

| 路径 | 用途 |
|---|---|
| / | 开屏故事与守护指挥台入口，风险试验与评估证据 |
| /guard | 守护指挥台，越界、WRI、引导、优先搜寻区域、派单和接回 |
| /elder | 老人端，一次一个适老动作 |
| /card | 家属核对与分享的协查卡 |
| /helper | 演示守护者回执 |
| /station | 演示候选站点回执 |
| /watch | 手表概念页面 |
| /lab | 走失推演台，换城、改条件、搜空验算和模型明细 |

从 `/` 进入守护指挥台。点时间轴“越界”和“升级”，查看风险趋势与老人听到的话。地图“先找这 3 片”用编号提示优先搜寻区域。编号只代表搜索顺序，无法确定老人位置。点“一键派单”查看演示回执，见到老人后点“已找到”，核对协查卡停止转发提示。确认到家后点“已接回家”。

模拟守护者和候选驿站均未接入真人服务。需要验证搜空重排时再打开 `/lab`，选北京望京，F6 点“搜过了，没找到”→“标准搜索”，看 G7 升至首位，点“撤销”恢复。

## 架构

- app.py 提供 HTTP 路由、会话、限流与静态文件服务。
- guard.py 与 risk.py 处理状态机、老人引导和 WRI。
- lab.py 处理 SPM 网格、分区、搜空更新和搜索计划。
- amap.py、mcp.py、falcon.py 封装高德 Web、MCP 与猎鹰能力及兜底。
- mcp_server.py 提供归途雷达自有的 POST /mcp。
- capabilities.py 是能力注册表，/api/capabilities 返回接线与成功台账状态。
- web/map.js 绘制地图和路线，指挥台使用编号区域，推演台用热力图展示模型明细。
- skill/guitu-search/SKILL.md 提供智能体调用约定。
- data/lab_presets.json 含北京、上海、成都、广州四个定稿录制条目。逐城读取 GET /api/lab/preset?id=... 返回 mode=recorded、externalCalls=0。三城画面无匹配底图时为示意网格。
- data/eval/search_report.json 是 V3 搜寻评估报告的唯一数值来源。

## 启动

离线运行不需要 Key。

    python app.py --mock --port 8071 --state local_v3

打开 http://127.0.0.1:8071/ 。独立 state 名可避免覆盖其他演示状态。

真实新地点推演需要本地 config.json。文件不进入提交包，且mock 不需要该文件。mock 模式下“换成我的地点”实时调用不可用，应选择录制预设。项目方报告一次杭州非预设城市 live 推演约 1.3 秒，6 步全部成功。这是单次实测，不代表平均性能或稳定性。真实定位流程只用模拟坐标验证，未用真手机测试。

## 守护状态与操作接口

指挥台从 `/api/guard/state` 读取当前状态。通过 `POST /api/guard/dispatch` 模拟派单。见到老人和到家时分别向 `POST /api/guard/resolve` 提交 `how=found` 与 `how=home`，分开记录两个确认点。守护进入升级状态时，`GET /api/guard/heat` 提供分区与场景，供指挥台标出优先搜寻区域，并可从 `/lab?from=guard` 复核。

## 推演与智能体接口

| 方法与路径 | 行为 |
|---|---|
| GET /api/lab/presets | 返回录制城市条目、实时可用状态与推演额度 |
| GET /api/lab/preset?id=... | 载入一个录制场景，零外呼 |
| POST /api/lab/run | 对明确输入的实时地点编排逆地理、天气、周边、路线与接应 ETA |
| POST /api/lab/update | 对已有场景零外呼重算，搜寻列表是完整当前状态 |
| POST /api/lab/wri | 本地计算 WRI |
| POST /mcp | 自有 MCP JSON-RPC 入口 |

SPM 概率字段用 0 到 1 小数。headingDeg 传 null 表示朝向未知，省略表示沿用。weather=live 在 update 里沿用场景天气，不外呼。搜寻更新按基础先验重算，撤销时从完整列表移除该分区。

## 高德接口与兜底

推演 run 主路径包括逆地理、天气、两组周边搜索、最多三条步行路线与驾车 ETA。每次实时 run 共用 9 次实际 HTTP 请求硬上限，握手、失败重试与兜底都占额度。录制预设与 update 不外呼。周边地点与路线影响 SPM，水系、轨道和主干道等仅作安全提醒。

| 用途 | 主接口 | 失败处理 |
|---|---|---|
| 最后位置地址 | Web v3/geocode/regeo | 缓存、MCP maps_regeocode、录制数据或空结果 |
| 天气 | MCP maps_weather | Web v3/weather/weatherInfo。按守护或推演场景使用相符录制天气或保留输入天气 |
| 周边点位 | Web v3/place/around，location/types/radius | MCP maps_around_search、匹配录制快照。无匹配则跳过 |
| 步行路线 | Web v3/direction/walking | MCP maps_direction_walking、录制路线、直线估算 |
| 接应 ETA | MCP maps_direction_driving | Web v3/direction/driving、明确标注的直线估算 |
| 地图显示 | JS API 2.0，中心/缩放/标记/路径 | Web v3/staticmap、匹配录制底图或网格参照 |
| 老人位置与围栏 | 猎鹰 geofence、trace、point 与 terminal 接口 | 本地围栏和轨迹状态继续工作，失败如实记入 trace |

关键参数、触发步骤和来源在 docs/方案文档-归途雷达.md 的高德能力表中列出。页面能力目录不等于实时成功记录。

## 自有 MCP 与 skill

推演台“模型说明”→“接到你的智能体”可复制归途雷达服务的 /mcp 地址与客户端配置。POST /mcp 提供 guitu_assess_risk、guitu_search_map、guitu_update_search、guitu_say_direction。直接 JSON-RPC 调用顺序为 initialize、notifications/initialized、tools/list、tools/call。

让支持技能文件的智能体读取 skill/guitu-search/SKILL.md。POA/POD/POS 用 0–1 小数。每次搜空更新发送完整 searched 列表。无状态更新保留 outsidePoaInitial。guitu_search_map 默认本地计算。高德 MCP 与归途雷达自有 MCP 是不同服务。

## 测试

以下命令在源码工作区的 anbu 目录运行。完整检查另需相邻 docs 和 submission 文档、Node 与 pytest。

    node --test
    python -X utf8 tests/test_guide.py
    python -X utf8 -m unittest discover -s tests
    python -X utf8 -m pytest -q -p no:cacheprovider tests/test_evaluate.py tests/test_eval_content.py
    python -X utf8 tools/run_checks.py

最近统一检查结果为 test_guide.py 313/313、test_lab.py 23 项、unittest discover 50 项、pytest 17 passed 与 7 subtests passed、Node 75/75、11 个 web JavaScript 文件语法检查通过。各入口有重叠，不相加。

搜寻评估生成脚本为 tools/eval_search.py。评估报告数字唯一来源为 data/eval/search_report.json。报告种子 2026、每组 300 趟、bootstrap 1,000 次。合成方向 T+30 面积中位数 SPM 1.2150 km²、由近到远 1.8225 km²。仅搜 0.5 km² 时旧扇形 25.67%，SPM 15.00%。随机游走 T+30 搜 2.0 km² 时由近到远 99.67%，SPM 86.33%。合成方向 T+60 的 SPM Top3 为 3.00%。各项 CI、配对差、消融与错配见评估报告第 5 章。全部是合成仿真。

## 构建与安全

docs/build_docs.py 读取方案 Markdown 与引用图片，生成 PDF/DOCX。submission/build_submission.py 递归收录 anbu 源文件，包含 lab.py、mcp_server.py、data/lab_presets.json、data/eval/search_report.json、skill、tests/test_lab.py 与 web 页面。

打包规则排除 config.json、data/quota.json、data/sessions、data/guard_state*.json、capability_ledger.json、call_log.jsonl、本机日志、pyout*.txt、.cdp-*.cjs、deploy 和证书目录。密钥只保存在本机，不随作品传递。
