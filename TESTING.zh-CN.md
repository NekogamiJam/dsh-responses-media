# 测试与兼容性

## 0.4.4 — DSH 0.3/0.4 全范围

- 最低版本围栏为 `>=0.3.0-0 <0.5.0-0`（包含 0.3/0.4 预发布，不包含 0.2 或 0.5）。移除 0.2 旧式工具注册分支；保留 0.3/0.4 仍需要的设置服务双键兼容。旧版 `video` 标记不会授权托管上传。
- 以 Node `24.22.3` 逐版运行 `test/host.mjs`、`test/hosted-sdk.mjs`、`test/client-sdk.mjs`：`0.3.0-alpha.1`、`0.3.0-rc.1` 至 `0.3.0-rc.5`、`0.4.0-alpha.1` 至 `0.4.0-alpha.3`、`0.4.0-rc.1`、`0.4.0-rc.2`、`0.4.1-alpha.1`。这覆盖发布时 npm 上落在围栏内的全部 12 版。验证工具注册和撤销、消息身份、设置插槽、清单边界及真实 pi-ai 适配器的模拟 Files/Responses SSE；未发起真实模型请求或实测 Desktop 设置交互。
- 64 项离线回归、语法检查和打包清单检查通过。下文较早版本章节均为历史记录，不代表本版仍支持 DSH 0.2。

## 0.4.3 — DSH 0.4.0-rc.1 适配

- 保留原有 0.2/0.3 范围及 `0.4.0-alpha.1`、`0.4.0-alpha.2`，新增 `>=0.4.0-rc.1 <0.5.0-0`。允许同一 0.4 系列的后续 RC 和 0.4.x，不放行 0.5 的预发布或正式版。范围内后续版本未逐一实测。
- 对照目标 SDK 和随包升级指南，设置服务键、模型卡片插槽、工具注册和 pi-ai 请求头扩展点仍可用；LLM 类型声明入口变更不涉及本插件，无需改运行逻辑。
- 使用 npm `0.4.0-rc.1` 隔离 SDK 与 Windows x64 Desktop `0.3.0-rc.5` 所带 SDK，在 Node `24.22.3` 运行 `test/host.mjs`、`test/hosted-sdk.mjs`、`test/client-sdk.mjs`。两版均验证了版本围栏、模型设置插槽、`read_media` 和实际 pi-ai 适配器的模拟 Files/Responses SSE 链。语法检查、64 项离线回归及打包检查通过。未安装 rc.1 Desktop、未实测桌面设置交互或调用真实提供商。

## 0.4.2 — DSH 0.4.0-alpha.2 适配

- 在原有范围及 `0.4.0-alpha.1` 之外，仅新增精确版本 `0.4.0-alpha.2`；不预先放行后续 alpha、rc 或正式版。
- 对照 alpha.1 → alpha.2 的升级指南与 alpha.2 SDK：设置服务仍使用 `remote:settings`，模型卡片插槽、原生工具注册、LLM 流与 `llm-pi-ai/request-headers` 事件仍可用。Workspace Files RPC、Agent 创建、计时器与会话搜索的迁移不影响插件使用的接口。保留 `remote.settings` 兼容入口，无需更改插件运行逻辑。
- 用隔离的 npm `0.4.0-alpha.2` SDK 和 Windows x64 Desktop `0.3.0-rc.5` 自带的 SDK，在 Node `24.22.3` 下运行 `test/host.mjs`、`test/hosted-sdk.mjs`、`test/client-sdk.mjs`：验证工具启停和模型切换、消息身份、模型卡片插槽等待设置服务、清单对已验证与未验证版本的判定，以及真实 pi-ai 适配器的模拟 Files/Responses SSE 链。`npm run check` 与 64 项离线回归均通过。未安装 alpha Desktop，未实际点击设置界面，未访问真实提供商。

## 0.4.1 — DSH 0.4.0-alpha.1 适配

- `engines.dsh` 保留原有 0.2/0.3 范围，只额外放行 `0.4.0-alpha.1`。后续 `0.4.0-rc.*` 仍需按实际版本复测，不预先放行。
- Cordis 的设置关联服务从 `remote.settings` 改为 `remote:settings`。客户端优先使用新键，旧宿主继续使用旧键；在 alpha 的别名兼容期内只注册一次提供商卡片插槽。
- 用 Windows x64 Desktop `0.3.0-rc.5` 随附的 SDK，以及单独安装在临时目录里的 npm `0.4.0-alpha.1` SDK，运行 `test/host.mjs`、`test/hosted-sdk.mjs`、`test/client-sdk.mjs`。两版均验证了清单版本门槛、工具注册和撤销、模型卡片插槽对设置服务的等待，以及实际 pi-ai 适配器的模拟 Files/Responses SSE 链。`npm run check` 与 64 项离线回归也通过。未安装 alpha Desktop、未实测设置界面点击、未请求真实模型线路。

## 0.4.0

全部为离线验证：以内存 `fetch` 模拟 Files 与 Responses 接收端，使用 FFmpeg 生成的合成 MP4 与 WAV。未发起真实提供商调用，未实测桌面端设置界面；`npm run check` 现已包含 `hosted-video.js` 的语法检查。

- 托管视频上传与重用（`test/hosted-video.test.js`）：显式附件或当前用户 `@` 引用的合成 MP4 上传原始字节一次，POST 到与 Responses 请求同源同路径前缀的 `/files`，表单含 `purpose=user_data`、`expires_after[anchor]=created_at`、`expires_after[seconds]=3600`，仅携带凭据头与已配置的非框架请求头（Cookie 等不转发），上传与推理请求均 `redirect:"error"`。重试与追问在原位置重用 `input_video_reference`（`execution:"server"`）与同一 `file_id`，不重复上传；仅在实际产生引用时向请求工具追加服务端 `video_read`，且与用户自带的工具共存。
- 能力与拒绝路径：带自定义前缀和认证头的模拟中转可接收任意模型 ID 的托管视频请求；模拟 Files 返回 HTTP 404 时不发送推理请求；模拟 Responses 返回 `Unsupported tool type: video_read` 时不自动抽帧。项目头变化或引用过期时不复用旧引用；旧版 `video` 标记不授权上传，仅音频时保留本地元数据与抽帧。
- 上传防护：无法匹配原始用户消息或工具回执、内置 `video_read` 执行模式冲突、线路或历史已撤销时不上传；历史轮次和运行时伪附件不能触发新上传；宿主文件服务拒绝模型所选路径时不发起网络上传。
- `read_media` 语义（`test/media.test.js`）：「音频」或「视频」任一开启即提供工具；仅开「视频」时音频文件报错要求先开启音频，视频文件按路径只返回元数据，指定选段参数会被拒绝并提示改用 `upload_video` 或关闭「视频」，`upload_video` 仅接受本机 `.mp4` 且不超过 64 MiB，与选段参数互斥，省略时只返回元数据；模型无图片输入时，画面与声音的合并请求降级为仅音轨（`frames_omitted:"image_disabled"`），仅请求画面报错。

本地命令：`npm ci --ignore-scripts`、`npm run check`、`npm test`（Windows x64）。语法检查与 64 项离线测试通过。`test/host.mjs` 在 Desktop `0.3.0-rc.3` 的真实宿主 SDK 中验证标准模式工具注册、切换、旧调用失效及远程主机拒绝；`test/hosted-sdk.mjs` 使用同一宿主的实际 pi-ai 适配器，验证模拟 Files 上传、最终请求中的服务端视频引用，以及收到服务端工具 SSE 后正常结束、不转本地工具调用。

## 0.3.2

离线比较模拟 Responses 接收端的实际请求项：本地文件覆盖后旧版保持原位置和字节，新 ID 由显式重读取得；删除、撤销路径权限或移除来源后不再回放。验证同轮去重保留原媒体块、`repeat` 可重发、原调用缺失时不产生悬空引用。测试还覆盖整段请求预算淘汰、关联去重提示撤回、各选段的预算提示及损坏附件局部降级。未用真实 Muze 请求推断缓存命中率。

## 0.3.1

使用合成录音模拟 `read_media` 成功后在同轮覆盖或删除源文件，以及 `@` 引用在请求准备完成后被删除。验证同一个 Responses 请求仍能发出，模型收到原路径重读提示，其他回执与音画保持原样。显式重读可使用新版本；旧 `media_id` 不会读取新内容。与媒体失效无关的解码错误仍按原方式传播。

## 0.3.0

离线回放测试还覆盖显式 `@` 引用的直传字节、视频元数据、音画选段、多次同名引用、代码示例、文件变化、快照过期及来源删除。比较的是模拟传输接收端的最终 `input`，不连接外部模型。

在 Windows x64 上，分别使用 Desktop `0.3.0-rc.1` 的内置 SDK 与 npm `0.3.0-rc.2` 的隔离 SDK 执行 `node test/host.mjs`。`DSH_INSTALL_DIR` 必须指向可解析对应版本宿主包的目录；Desktop 的 `app.asar` 需要宿主 Node 运行时。两版均通过真实工具注册器、模型目录、切换和失效调用检查。测试还使用 SDK 消息构造器与本地模拟适配器，确认用户、模型、工具结果和运行时提醒经 LLM 分发后保留消息 ID、来源和工具调用 ID。

另以两版真实 `dsh-llm-pi-ai` 适配器、合成 WAV、内存 `fetch` 和模拟 SSE 响应做离线验证。对照最终 Responses `input`，确认工具选段跟在对应 `function_call_output` 后，追加运行时提醒、进入 idle 后追问，以及上传附件后再次进入 idle 并追问，都保留此前输入项的内容和顺序。此项验证不调用真实模型，不代表上游缓存命中率。

`0.3.0-rc.2` 的模型设置组件与 `0.3.0-rc.1` 对照未见影响插件的结构变化。上述 rc.2 验证使用服务包而非完整桌面应用，未实测 rc.2 桌面设置交互。

## 0.2.2

在模型设置中保存媒体选项。确认保存进度及成功消息紧跟顶部的提供商保存提示，折叠后的提供商卡片不增高。模拟媒体写入失败后点击“重试”，确认成功提示仍在顶部。保存过程中切换卡片，确认旧提示不会附到新提供商的消息上。

## 0.2.1

沿用下列本地命令。新增短 M4A 显式传入 300 秒终点和画面参数的回归用例，核对工具回执、Responses 时间标签、音频内容、视频末尾截断、无效区间及实际选段预算。

## 0.2.0

在 Windows x64 上执行 `npm ci --ignore-scripts`、`npm run check` 和 `npm test`。测试使用合成的录屏和声音，并检查本地构造的 Responses 请求体。用例覆盖媒体元数据、原始音频字节、按路径选段、时间戳、音画同步、裁剪、长音频、取消、路由隔离和工具回传。

在 DSH 的 Node 环境中将 `DSH_INSTALL_DIR` 指向已安装的宿主 SDK，执行 `node test/host.mjs`。这项额外检查使用真实 DSH 工具注册器，以及模拟的模型选择和设置，验证空会话、模型切换、失效调用、接口地址变化和协议切换。已通过的宿主版本为 `0.2.2-rc.5` 和 `0.3.0-rc.1`。

在 `0.2.2-rc.5` Windows Desktop 上，已通过设置页启用音频和视频，验证模型在没有本轮附件的会话中直接按路径读取 MP4，接收画面和声音。实际兼容性也取决于上游对 Responses 音频、图片和函数调用的支持。

## 版本范围

插件适配两代 DSH 工具注册器。首批本地请求链验证覆盖 0.2.2-rc.2 至 rc.5、0.2.3-alpha.2 至 alpha.4、0.3.0-alpha.1 和 0.3.0-rc.1。0.2.3-alpha.1 的隔离环境在创建 LLM 服务时出现 Cordis 兼容错误，版本范围排除了该版本。后续 0.3.x 允许安装，界面结构和发送链需随宿主更新复测。
