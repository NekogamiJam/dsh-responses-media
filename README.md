# dsh-responses-media

[English](README.en-US.md) · [测试与兼容性](TESTING.zh-CN.md) · [GitHub Releases](https://github.com/NekogamiJam/dsh-responses-media/releases)

让 DeepSeek Harness 的 OpenAI Responses 模型听取原始音频，按需查看本地视频。模型可以先查看时长和音轨，再按时间范围读取带时间戳的画面和声音。

## 安装

适用于 **Windows x64** 的 DSH 标准模式，使用 pi-ai 的 HTTP Responses 流式线路。插件通过 npm 安装固定版本的 FFmpeg 和 FFprobe，解码依赖约占 145 MB 磁盘空间。

在 DSH 插件管理器中添加 `dsh-responses-media@0.2.2`，或运行以下命令。

```sh
dsh plugin add dsh-responses-media@0.2.2
```

也可以从 [GitHub Release](https://github.com/NekogamiJam/dsh-responses-media/releases/latest/download/dsh-responses-media.tgz) 下载 `.tgz` 安装包。插件代码采用 [MIT 许可](LICENSE)，解码器依赖及各自的许可证见[依赖清单](README.en-US.md#decoder-packages)。

## 使用

在 Windows x64 的 DeepSeek Harness 桌面端选择「设置 → 模型」，编辑已保存的 OpenAI Responses 提供商，展开 GPT-6.3 Astra，在「输入类型」中勾选「音频」或「视频」，点击保存。两项默认关闭，按提供商、模型和接口地址生效。新建线路需先保存一次。视频需开启图片输入，视频自带的声音跟随视频开关。

在标准模式下，只要当前模型启用了音频或视频，`read_media` 就会出现在工具列表里。可以直接问“用刚才找到的录像，听一下最后五秒”。模型可以通过现有文件工具定位文件，再把本机绝对路径或相对当前会话工作目录的路径交给 `read_media`。可以选择工作区外的本机文件。切到未启用的模型后，工具从该模型的工具列表中移除，旧调用会报错。

只传 `path` 会返回媒体 ID、时长、尺寸、帧率和音轨信息。指定 `modalities` 可直接选段，例如 `{"path":"clips/demo.mp4","start_seconds":1,"end_seconds":4,"modalities":["frames","audio"]}`。可用同一会话中取得的 `media_id` 代替路径。在同一模型下，工具按路径打开的最近 128 个媒体 ID 可用于后续追问。切换模型、文件变化或重启后可重新使用路径。工具按实际媒体流判断音频和视频开关。音频开关控制独立音频，视频开关包含视频原声。

`end_seconds` 超过文件时长时，工具读到文件末尾，返回实际起止时间。起点必须在文件内，结束时间必须晚于起点。按实际区间检查 300 秒音频和 64 帧上限。纯音频读取忽略画面参数，空字符串路径或 ID 视为未提供。

聊天附件和 `@` 引用仍支持自动识别。含空格的路径可写作 `@"C:\Media\录屏 1.mp4"`。使用模型工具直接读取时，路径参数传文件名本身。仅支持本机文件。

可以问“每秒的画面是什么颜色？分别响了几声？”或“找出语气发生变化的时间，并说明当时的画面”。上游需要支持 `input_audio.audio_url`，视频另需普通函数调用和 `input_image`。模型可能多次选段并发起请求，费用由所选提供商计收。模型的回答取决于实际选取的时间和采样密度。

- 音频按内容识别 WAV、MP3、M4A、音频 WebM 和 Ogg。适合直传的原始音频作为 data URL 发送，限制为 20 分钟、单个 data URL 50 MiB、请求内音频文件合计 64 MiB。其他可解码音频由模型分段读取。
- 视频先提供名称、时长、尺寸、帧率、音轨信息和会话 ID 范围内的媒体引用。模型调用 `read_media`，本地 FFmpeg 按选段提供带时间戳的 JPEG 和 24 kHz 单声道 WAV。每次音频最长 300 秒，画面最多 64 帧，默认 1 fps、长边 1024，最高 8 fps、长边 2048。支持归一化区域裁剪。旧片段在请求预算有限时按最新优先保留。
- 聊天附件按会话可见的文件记录恢复引用，DSH 的附件大小限制适用于上传方式。本机视频按需在原位置解码。选取的图像和音频会发送到当前启用的模型线路。
- 插件使用模型卡片插槽和局部 React Portal。遇到无法识别的模型行时，可在同一张卡片上单独保存媒体设置。原生提供商保存和媒体选项保存分两步完成，看到“媒体选项未保存”时请重试或重新打开卡片检查草稿。
- 使用原有 pi-ai 的 HTTP Responses 流式请求。插件在 Host 上包装 `fetch`，通过异步上下文核对会话、路由、模型、地址与请求类型。关闭插件将移除控件及工具并停用包装。PTC 嵌套调用、远程文件后端和 WebSocket 传输未纳入支持范围。

## 相关项目

[dsh-responses-persistent](https://github.com/NekogamiJam/dsh-responses-persistent) 为同类 Responses 模型增加 Persistent 推理档位，让模型在多次工具调用之间查看当前时间和剩余预算。本插件负责音频和视频输入。两者互不依赖，可分别安装。
