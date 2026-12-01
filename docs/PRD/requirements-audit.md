# 舞蹈老师需求总台账

> 最后核对：2026-11-19
>
> 权威产品文档：`docs/PRD/PRD-v1.0-complete.md`。本文件作为逐项防回归台账，不替代完整 PRD。
> 用途：任何重构、回滚和部署都必须逐项检查，避免修一个问题时丢掉别的功能。
>
> v1.4 音乐分轨的冻结设计见 `docs/PRD/v1.4-final-phase-1-design.md`。后续已批准隔离实测与后台实现；本次用户明确要求切轨，v1.3.7 开放已配置本机的基础 Audio Layer，不代表多轨波形／节拍融合或 Safari/iPhone 全部验收。历史 Stage 0A 基准不因新版本改写。

## 1. 需求源与优先级

1. `dance_teacher_prd.md`：产品总规划。文末明确“Phase 1（MVP）以 P0 需求为准”。
2. Git 历史 `6fe2fa9:docs/PRD/loop-redesign-prd.md`：循环 v2 的交互真相源；本次落实其全部 P0/P1。
3. Git 历史 `2dd1c36:docs/frontendize-prd.md` 与
   `6fe2fa9:docs/prd_browser_beat.md`：纯浏览器部署提案。其“保留全部交互”和
   BPM 精度要求继续有效；“零后端”是技术假设，已被真实 iPhone MOV 验证否决。
4. `docs/system_design.md`：FastAPI + React 的实现契约；2026-08-08 补记为
   Docker 单容器、同源生产部署。

发生冲突时，先守产品行为与真实准确度，再选择实现架构。不得为了静态免费部署
牺牲视频格式兼容、外链入口、BPM 精度或已有教学交互。

## 2. Phase 1 P0 功能核对

| PRD | 当前实现 | 验证入口 |
|---|---|---|
| P0-1 本地文件 + URL、进度、失败重试 | 本地/URL 均保留；大文件 4MB 分块、幂等上传、自动重试 | `Uploader`、`client.test.ts`、`uploader.test.tsx` |
| P0-2 librosa BPM + 8 拍分段 | 服务端 ffmpeg/librosa，与本地使用同一算法；>200 BPM 声学细分默认折为可练的半速舞蹈计数并降置信；可一键试半速/倍速、手填或 Tap BPM 后固定重算 | 后端 beat/segment/false-double 测试；本机 5 首 golden；`BeatInfoCard.tapTempo.test.tsx` |
| P0-3 四阶段分析进度与重试 | queued → extracting → beat_detecting → segmenting → done/failed | `AnalysisPage`、API retry 测试 |
| P0-4 小节列表、点击跳转、当前节高亮 | 保留；多节模式下该列表同时承担唯一勾选入口 | `SegmentList.multiSelect.test.tsx` |
| P0-5 播放器基础操作 + 变速/进度 | 单击播放/暂停；普通双击任意位置全屏，Shift+双击左右保留逐拍定格；页面级旧扒舞键统一，逐拍保留播放态；⌘J 时间定位；0.05× 调速、六档循环、AB、镜面、口令、已学和全屏均保留；0.25x–1.5x 变速；真实音频波形支持鼠标/触控拖动、键盘 seek、A/B 标记与选区 | `VideoPlayer.test.tsx`、`playerShortcuts.test.ts`、`LessonPage.jumpTime.test.tsx`、`useBeatSync.step.test.tsx`、`ControlBar.loopButton.test.tsx`、`WaveformTimeline.test.tsx`、`test_waveform_peaks.py` |
| P0-6 分段循环 | 当前、前节、后节、单节、多节、AB 六档模式，共用一个“循环”总开关 | 循环测试组 |
| P0-7 1–8 数拍 + 脉冲 | rAF 驱动，节拍叠加层独立镜像；三音色节拍器提供 ½×/1×/2× 提示密度，第 1 拍重音，快拍由视频媒体时间穿越半拍中点触发 | `BeatOverlay.test.tsx`、`countVoiceAudio.test.ts`、`metronomeTiming.test.ts`、beat sync 测试 |
| P0-8 镜像/视角 | 单机位视频镜像默认开；拍点镜像独立控制 | `ControlBar.loopButton.test.tsx`、`VideoPlayer.test.tsx` |
| P0-9 本地进度恢复 | localStorage + IndexedDB；循环 v2 状态纳入持久化 | `localProgress.test.ts` |
| P0-10 已学会标记 | 教学页标记、左栏状态、进度页汇总 | `lessonStore.test.ts`、Progress 页面测试 |

## 3. 循环 v2 + v1.1 精细练习档核对

| 范围 | 已落实行为 | 回归护栏 |
|---|---|---|
| P0-1~4 | 仅一个固定文案“循环”按钮；按钮只开关；当前/前节/后节/单节/多节/AB 六选一；多节空选置灰 | `ControlBar.loopButton.test.tsx` |
| P0-5~7 | 删除重复 `LoopPanel`；多节勾选只在左栏出现；其余五档不出现勾选框 | 全局 `LoopPanel` 搜索为空；`SegmentList.multiSelect.test.tsx` |
| P0-8~9 | 单节前后各一拍；点哪节自动开循环并强制锁到该节，避免旧目标回拉 | `beatSync.test.ts`、`useBeatSync.multi.test.tsx` |
| v1.1-1 | 当前动作循环=上一拍＋当前拍＋下一拍；真实 seek 重锁，自动 seek 不重锁 | `beatSync.test.ts`、`useBeatSync.multi.test.tsx` |
| v1.1-2 | 前节=上一节 8 至本节 5；后节=本节 4 至下一节 1；首尾截断 | `beatSync.test.ts`、`useBeatSync.multi.test.tsx` |
| v1.1-3 | 前节/后节/单节左栏秒数与实际引擎同源；上下文拍内切模式不串节 | `SegmentList.multiSelect.test.tsx`、`useBeatSync.multi.test.tsx` |
| P0-10 | 连续多节合并成一个块；非连续块按顺序轮转；块前后各一拍 | `useBeatSync.multi.test.tsx` |
| P0-11 | AB 拍点对齐；只有 AB 模式且总开关开启时驱动 AB 引擎 | `abLoop.test.tsx`、LessonPage 映射 |
| P0-12 | 单击画面播放/暂停；双击全屏，Shift+双击左右逐拍定格，方向不受镜像影响；页面非编辑区 `?` 打开完整按键表；对照快捷键与全屏目标为可见画布 | `VideoPlayer.test.tsx`、`playerShortcuts.test.ts`、`fullscreen.test.ts`、`compareMode.test.tsx`、`useBeatSync.step.test.tsx` |
| P0-13 | 新状态字段和旧 `loopSegment` / `abLoop.enabled` 存档迁移 | `localProgress.test.ts` |
| P0-14 | 切模式只改 store，不 seek、不暂停 | store 单元测试 + 引擎模式回归 |
| P1-1 | 状态摘要：关闭、当前三拍、前/后半节、单节、多节区间折叠、AB 端点 | `ControlBar` |
| P1-2~3 | 多节“全选/清空”；选择态与当前播放态分别显示 | `SegmentList`、store 测试 |
| P1-4~5 | AB 控件仅 AB 模式显示；无效 AB 禁用；多节清空自动关循环 | 控制栏与 store 测试 |
| P1-6 | 点文字跳转；点 checkbox 只勾选，两个热区互不串扰 | `SegmentList.multiSelect.test.tsx` |
| P1-7 | 六档循环模式、开关、选择、AB、次数均持久化 | `useLocalProgress` |

循环 v2 的 P2 属于原 PRD 明确列出的可选/非目标：Shift 连选和进度条循环块
仍记录在后续路线；其中基础播放器快捷键与“循环次数上限 UI”已经提前完成。

## 4. 已有增强能力（不得回归）

- 用户本人录制的本地 1–8 WAV 口令，可开关；同一音源同时输出到扬声器和对照录制混音总线。资产 manifest 锁定 8 段音频的格式、顺序与校验值。
- 低置信度提示、自动/固定 120/手动第一拍/手填 BPM 重算；节拍信息卡可一键试当前结果的半速/倍速计数层。
- Tap BPM 以最近有效点按间隔的中位数抗手抖，至少 4 次后填入现有固定 BPM 重算入口；三音色节拍器带 ½×/1×/2× 提示密度、第 1 拍重音、独立音量和课程持久化，并进入对照录像混音。节拍速度只改变提示音，不改课程 BPM、拍点或循环。
- 拍点偏移采用“草稿 → 重新计算拍子”两段式确认；确认后所有播放/循环功能读取同一新网格，首尾不足 8 拍的小节仍保留并覆盖完整视频时长。
- 我的课程、断点续学、已学小节、完成度百分比和累计练习时长统计。
- 摄像头左右对照、录制、下载；授权后列出所有 `videoinput`，可选择 Mac 内置、iPhone 连续互通相机或其他摄像头并记住选择，断开时回退系统默认；默认镜头正忙时仍可在错误页直接改选 iPhone 后重试。老师视频仍由同一个六档循环引擎驱动，开始录制不取消循环。对照 Canvas 写入左上拍数，老师原声+已开启口令混为单音轨；录制镜像写入文件，回看镜像独立。双视频合成与相机输入以 30fps 为目标；v1.3.11 支持时优先 H.264/AAC MP4，失败保留 VP8/WebM 回退。连续重录会释放每次捕获轨；重复启动和退出时的迟到异步回调由录制生命周期序号隔离，不会产生幽灵录像或泄漏计时器。
- v1.3.8 摄像头枚举单独使用请求序号，过期成功／失败均不改列表；关闭面板使旧请求失效。失败保留最后成功列表并显示原因，设备变化处理只根据有效成功结果判断断开，不将读取失败当作断开。实际 iPhone 可见性仍需 macOS／Chrome 提供，未以 mock 测试冒充真机成功。
- 内置示例、单击画面播放/暂停、双击全屏、Shift+双击左右逐拍定格、完整扒舞快捷键及内置帮助、循环次数限制。键盘前/后一拍在播放中会从目标拍继续播放，在暂停中保持定格。

v1.3.11 录制护栏：H.264/AAC MP4 在能力查询通过时优先，仅在开始前同步构造失败时回退旧 WebM 编码；不在录制中重启／换源，实际 MIME 决定下载扩展名。720p、captureStream(30)、相机与声音路由不改。已限速历史按实际墙钟与连续帧游标取帧，替代严格 floor 的抖动重复；正常可前后量化约一帧，真实采集停顿仍可能更迟，清理／新 epoch 必须清游标，覆盖丢失仍返回 null。必须同时测 150/200/500ms，不把模拟取帧或合成编码帧率冒充 iPhone 实录。

v1.3.12 交互护栏：旧键位与业务回调不替换，统一为单一页面监听＋最新回调 refs；编辑／IME／菜单／弹窗／录像原生回看不误操作老师，按钮／滑杆保留原生按键，只有明确 Mac 别名接管组合键。普通与对照双击全屏均不得播放／暂停／seek／停止录制；原左右定格保留 Shift 修饰，所有处理过的快捷键取消待执行单击。全屏帮助／时间弹窗必须位于全屏子树，不让弹窗点击冒泡成视频手势。Jump 输入只经现有 seek，不改 BPM／AB／循环／录制／相机／音频／Stem。

v1.3.13 录音护栏：原曲 captureStream 的音轨可以迟到，不能仅凭共享输出 track 存在就当录音成功；须事件驱动接入，老师正常 play 后确认就绪（不得在 play 前等待造成死锁），并停止重复视频捕获轨。0ms／正补偿均不得吞掉音频初始化／addTrack 失败；就绪前手动停录、退出／重录及旧异步回调不能产生无声下载或扰动新录像。真实音源连接失败或超时明确报错，合法 Stem 全静音不据音量误判失败；共享总线、扬声器、画质、编码、相机及补偿值不变。回归入口 `countVoiceAudio.test.ts`、`compareMode.test.tsx`，真实编码证据见 `docs/releases/v1.3.13.md`。

## 5. 已登记的后续阶段（不是本轮遗漏）

v1.3.14 拍点显示／恢复护栏：普通画面数拍固定右上角且宽度受限；8 个拍点和所有小节跳转分开，高亮分别读取 beatIndex/currentSegment，镜像不能将数字挤出画面，横向滚动条不能遮住跳转按钮。进度未 ready 不启动课程加载，结果在存储／恢复完成后与媒体一同发布；初次应用倍速必须覆盖媒体后挂载，进度写入须匹配当前课身份。手动 BPM 重算不得移动视频时间或播放态，当前节重映射且缓存网格更新；跨课迟到重算不能覆盖新课。新回归 `LessonPage.loadLifecycle.test.tsx` 保留真实播放器和节拍 hooks。原相机／录音／循环引擎不改，已学／多节数字 ID 与 AB 拍序号的一般重算迁移仍为历史边界，不擅自清除用户非空选择。

v1.3.7 本地切轨回归护栏：`stemAudioLayer.test.ts`（被动 follower、暂停／播放／seek／变速／清理，无持续 seek）；`useStemMusic.test.tsx`（切课／异步取消／录制锁／Focus 恢复）；`practiceActivity.test.ts` 与 `compareMode.test.tsx`（实例隔离、录制前 ACK、取消／故障）；`countVoiceAudio.test.ts`（不泄漏原曲、全静音、150ms 只作用录音支路）。原有 loop/store/camera/beat 状态不迁移。

v1.3.9 音律突出护栏：C 为规范 Other 的独立衍生缓存，采用用户确认的较强 HPSS 减打击声参数，不重跑已有 Demucs、不改四轨完成标记。播放仅在现有 Other follower 更换已缓存来源，不新增常态时钟；播放／暂停状态由老师决定，录制中锁定 C 文件来源，C 与口令／节拍器沿用同一总线。处理失败保留原四轨，不能将 C 标成保证干净的纯主旋律。冻结的完整 v1.4 路线和历史基准不变。

v1.3.10 对照流畅度护栏：绘制以累计截止时间保持约 30fps，真实回调中断后不追赶旧帧；停止清理回调与截止时间。正补偿使用已限速的合成帧历史，不再次按易受绘制成本抖动影响的墙钟间隔丢弃；保持固定容量、真实采集时间、严格不晚于目标的选帧与预热／排空。新增刷新率、抖动、停顿、缓存覆盖回归；720p录制、相机格式、同步值和声音路由不变。不能把模拟重放 30fps 说成实际 iPhone 帧率。

总 PRD 的 P1-2 前奏/间奏智能跳过、P1-3 拖动分段边界、P1-5 姿态识别原型，
以及 P2 的账户同步、社区分享、官方课程、细粒度 AI 纠错、移动 App，均属于总 PRD
明确标注的 Phase 2/远期路线。它们保留在总 PRD 和本台账中，不得在未来规划时丢失，
但不作为当前 Phase 1 发布的完成门槛。

## 6. 发布门槛

每次发布至少通过：前端 typecheck + 全量 Vitest、后端全量 pytest、Docker 构建；根目录、容器与 `/health` 必须使用同一版本号，
并在正式 URL 用真实 MOV 验证上传、BPM/置信度、六档循环和手机端播放。
