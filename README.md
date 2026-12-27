![dsh-fofatoto · Zero-F-Point FOFA Recon Workbench for DeepSeek Harness](docs/readme-cover.jpg)

# dsh-fofatoto

[![npm 版本](https://img.shields.io/npm/v/dsh-fofatoto?style=flat-square)](https://www.npmjs.com/package/dsh-fofatoto)
[![GitHub 发布版](https://img.shields.io/github/v/release/keyblues/dsh-fofatoto?style=flat-square)](https://github.com/keyblues/dsh-fofatoto/releases)
[![GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue?style=flat-square)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-2ea44f?style=flat-square)](package.json)
[![DSH](https://img.shields.io/badge/DSH-0.1.7--rc.1_to_0.4.x-4D6BFE?style=flat-square)](package.json)

**dsh-fofatoto 是专为 DeepSeek Harness（DSH）Agent 打造的零 F 点消耗 FOFA 空间测绘工作台插件。**
内置「侦察 (`fofa_scout`) → 检索 (`fofa_query`) → 游标采集 (`fofa_collect`) → 本地二次加工 (`transform`)」完整闭环，同时提供纯本地 `icon_hash` 计算 (`fofa_icon`) 与多配置源控制中心。

---

## 核心设计原则：架构级 0 F 点保障

根据 FOFA 官方 API 计费规则与实测验证，插件在传输层与策略层设置四道不可绕过的硬防线：

1. **硬锁 `page=1`，物理封禁官方深翻页**：全插件绝不调用 `/api/v1/search/next`，`/api/v1/search/all` 底层写死 `page=1`，工具入参不暴露 `page`。
2. **`(${query}) && before="..."` 时间游标深拉**：大批量采集仅使用 `before` 时间游标配合 `page=1` 分批拉取；自动补全外层括号保护 `||` 逻辑优先级，并内置游标停滞检测。
3. **官方离散 VIP 门禁 + 中转站自适应探测**：
   - 官方账号先核验离散 `vip_level`（准确识别 `vip_level=22` 教育账户等同个人版）：仅个人版及以上放行 `/api/v1/host/{host}`，仅专业版及以上放行 `/api/v1/search/stats`；不达标自动本地拦截或回退至 `page=1` 本地聚合，绝不越级触发 F 点消耗。
   - 第三方中转站支持按源配置 `host` / `stats` 为 `auto`（自动探测，遇 404 缓存降级）/ `enabled` / `disabled`，兼容可用这两类接口的中转站，也不在不支持的中转站上反复撞错。
   - 全量历史 (`full=true`) 与高阶重字段 (`body` / `icon` / `fidv2` / `structinfo`) 默认锁定禁用，按需在高级策略开启。
4. **运行时 F 点熔断器（F-Point Tripwire）**：每次响应实时核验 `consumed_fpoint`；一旦检测到大于 0，立即保存已落盘数据与断点并中止后续批次。

---

## Agent 测绘工作流

```mermaid
flowchart LR
    S["fofa_status<br/>查额度与能力门禁"] --> I["fofa_icon<br/>0额度算 icon_hash"]
    S --> C["fofa_scout<br/>count / stats / host 侦察"]
    I --> Q["fofa_query<br/>page=1 + TTL缓存 + 本地统计"]
    C --> Q
    C --> D["fofa_collect start<br/>before 游标 + 原子断点"]
    Q --> D
    D -->|中断/限速| R["fofa_collect resume<br/>凭 jobId 零重复续拉"]
    D -->|追问筛选/转格式| T["fofa_collect transform<br/>0额度本地加工"]
```

---

## Agent 工具矩阵

| 工具 | 核心用途 | 额度与 F 点消耗 |
| :--- | :--- | :--- |
| `fofa_status` | 查看激活配置源、额度、会员能力门禁及工作区已有数据集作业 | **0 额度、0 F 点** |
| `fofa_scout` | `count`（单/批量摸底）、`stats`（聚合统计，不支持时自动回退本地样本统计）、`host`（单主机端口指纹画像） | 基础查询/聚合额度、**0 F 点** |
| `fofa_query` | 单页资产检索（硬锁 `page=1`），内置字段预设 (`minimal`/`web`/`infra`/`cert`/`fingerprint`)、本地语法与字段校验、TTL 缓存、纯本地分布计算 | 缓存命中 **0 额度**；实时查 1 次、**0 F 点** |
| `fofa_collect` | `start`（单条或 `{}` 批量采集为 `jsonl`/`csv`/`json`/`txt`，真正按 `dedupBy` 去重且不污染输出列）、`resume`（凭 `jobId` 零重复续拉）、`transform`（本地筛选/去重/统计/转格式）、`list` | `start`/`resume` 恒锁 `page=1`；`transform`/`list` **0 额度、0 F 点** |
| `fofa_icon` | MurmurHash3 计算网站 favicon 或本地图标的 `icon_hash`（含 SSRF 校验，拒绝内网与云元数据地址） | **100% 本地计算、0 额度** |

---

## 安装与配置

- **运行要求**：Node.js ≥ 20，零第三方 npm 依赖，兼容 DSH `>=0.1.7-rc.1 <0.5.0-0`（含 `0.3.x` 与 `0.4.0-rc.1`；运行 DSH `0.4` 宿主需 Node.js `^24.22.3 || >=26.13.1`），由 `engines.dsh` 声明。
- **在 DSH Web 安装**：侧栏「插件」→「添加插件」→ 输入 `dsh-fofatoto`。
- **CLI 安装**：

```sh
dsh plugin --profile web add dsh-fofatoto
```

### 多配置源与策略控制中心

启用插件后，在 DSH 插件详情页可直接管理多套配置源（如「官方账号」与多个「中转站」）：
- **安全凭证**：Key 加密写入 Harness 凭据库，支持显示/隐藏切换与原位二次确认清除。
- **中转站能力开关**：按源设置 `host` / `stats` 策略（自动探测 / 启用 / 禁用）与自定义账号校验模板。
- **连接测试回执卡**：一键实测账号类型、会员等级、剩余额度、延迟与端点支持情况。
- **高级策略面板**：直接在页面调整默认预设、单次采集上限、时间预算、批间等待、缓存 TTL、是否放开 `full` 历史查询等，无需手动编辑 YAML（高级用户仍可在 profile 的 `cordis.patch.yml` 中按行 ID `fofatoto` 覆盖，见 [默认配置](cordis.patch.yml)）。

---

## 对话示例

> 先用 `fofa_status` 看下当前账号可用能力和额度，再用 `fofa_scout` 统计 `domain="example.com"` 的端口和协议分布。随后把资产按 IP 去重采集为 JSONL，并从里面本地筛选出 443 端口的 URL 单独保存一份 TXT。

Agent 将依次完成：
1. 查清状态与门禁（`fofa_status`）
2. 摸清分布（`fofa_scout`）
3. 游标采集落盘（`fofa_collect action="start"`）
4. **0 额度本地提取 443 端口 URL**（`fofa_collect action="transform"`）

---

## 开发与测试

### DSH 0.3 / 0.4 适配进度

`0.3.0-rc.1` 起，渲染器从模块记录的 `meta().stylesheets` 安装本插件的样式，插件不再自己插入 `<style>`；更旧的客户端没有这个通道，仍由插件持有的样式标签负责，卸载时一并移除。

模块加载器在 0.3 中作为 `modules` 服务发布，而 Cordis 只允许访问声明在 `inject` 里的服务。因此样式分支用 `ctx.get('modules')` 读取（读取服务但不要求注入），直接读 `ctx.modules` 会触发 `cannot get property "modules" without inject` 并让整个客户端半区激活失败——`v1.0.0` 发布了这个问题，`v1.0.1` 修复。测试用带注入守卫的上下文验证，访问未注入的服务会像浏览器里一样抛错。

针对 `dsh-v0.4.0-rc.1`，`package.json` 中的 `engines.dsh` 已放宽到 `>=0.1.7-rc.1 <0.5.0-0`，避免 `evaluatePluginCompatibility` 跳过插件。已在独立的 `@deepseek-ai/dsh@0.4.0-rc.1` 包（Node.js `24.22.3`）上验证兼容性评估、`cordis.patch.yml` 解析、宿主 `ToolsService` / `SkillRegistry` 注册与卸载、Web 路由鉴权头校验，以及客户端 `ClientModuleSystem` 加载、`meta().stylesheets` 样式挂载与展开卡片的 `InspectButton` 渲染；桌面端整包 UI 交互验证仍待补齐。

### 本地检查

```sh
npm run build:client   # 从 src/shared + src/client 确定性构建单文件 client.js
npm test               # 校验 client.js 同步并运行全部单元/集成/UI 测试
```

推送与 `package.json` 版本一致的 `v*` 标签后，[发布工作流](.github/workflows/publish.yml) 将自动运行测试并发布至 npm（Trusted Publishing）和 GitHub Releases。

---

## 许可

本项目采用 [GPL-3.0-or-later](LICENSE)，核心理念与算法源自 [fofatoto](https://github.com/keyblues/fofatoto)。
