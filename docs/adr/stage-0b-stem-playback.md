# ADR · v1.4 Stem 播放表示

- 状态：**PROVISIONAL / 等待 Stage 0B 真机数据**
- 日期：2026-09-30
- 关联设计：[`../PRD/v1.4-final-phase-1-design.md`](../PRD/v1.4-final-phase-1-design.md)
- 测试协议：[`../benchmarks/stage-0b-protocol.md`](../benchmarks/stage-0b-protocol.md)

## 决策背景

产品需要四轨独立 mute/Focus、同一 teacher 时间轴和 active mix 录制，同时必须保护当前 v1.3.3 的循环、逐拍、倍速和对照性能。性能参照仍是冻结的 v1.3.1 Stage 0A 数据。冻结设计保留三个候选，禁止凭理论提前淘汰任一候选。

## 当前结论

尚不选择主 adapter。

2026-10-02 的 [v9 隔离验证](../benchmarks/stage-0b-v9-oct02-report.md) 已新增真实 Chromium 短测，但仍存在失败/缺证据。另见 [长素材 C 生成成本](../benchmarks/stage-0b-server-generation-report.md)：未缓存 weighted recipe 不适合即时交互；不得用历史短素材 latency 推断整首歌首次生成成本。主 adapter 与发布预算保持未决。

- Candidate A（单 8ch bundle）仍是架构首选候选，因为只有一个 follower，四轨天然 sample aligned；但 Chromium smoke 已证明 AAC/7.1 表示会发生声道 identity/mapping/crosstalk failure，不能仅凭容器 metadata 上线。PCM 仍需 Safari/iPhone 实测。
- Candidate B（四 follower）是正式候选；只有在正常播放无需持续 seek、长时漂移和录制满足预算时才可采用。
- Candidate C（server stereo recipe）是必须保留的平台 fallback；它支持加权 Focus 和有界 recipe LRU，不能退化为固定 15 个 mute mask。Chromium 冷 recipe p95 约 5.01 秒，产品化前必须解决预生成/预热或等待反馈。

## 决策树

1. A 的压缩表示在 macOS Safari 与 iPhone Safari 均通过：A 为主，C fallback。
2. A 失败而 B 通过同步、资源、循环与录制门槛：B 为主，C fallback。
3. 某平台 A/B 均失败：该平台使用 C。
4. 运行时只能依据实际 capability probe，不能只看 UA。

## 尚缺证据

- macOS Safari A/B/C raw JSON
- iPhone Safari A/B/C raw JSON
- background/resume、Bluetooth/AirPods
- Continuity Camera + recording 压力
- Safari/iPhone 实际录音的声道映射、Original leakage、Focus gain 与脉冲对齐（Chromium 5/5 practice-bus 录音已通过离线频谱/水印验证）

## 后续门

冻结时约定补齐真机数据并更新本 ADR 为 `ACCEPTED` 后再请求 Stage 1 批准。后续用户于 2026-10-03 明确要求继续正式 Stem；2026-10-04 先实现不依赖 A/B/C 的后台 canonical/cache/peaks 部分，保持默认关闭。此执行推进不代表本 ADR 已接受，不选定播放表示，不开放 Mixer，不绕过 Safari/iPhone 及对照录制压力验收。
