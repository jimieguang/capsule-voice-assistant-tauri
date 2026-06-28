# ASR-Tauri

一个基于 Tauri、React 和 SenseVoice 的桌面悬浮语音识别胶囊 Demo。

## 功能

- 桌面悬浮胶囊窗口
- 点击展开后采集麦克风音频
- 自动启动随包 SenseVoice sidecar 服务
- 首次使用时下载 SenseVoice full model
- 通过 WebSocket 将音频发送给本地 SenseVoice 服务
- 实时显示 partial 文本，并在 final 后固化识别结果
- 支持透明窗口、置顶显示和鼠标穿透区域控制

## 环境要求

- Windows 10+
- Node.js 18+
- Rust 1.70+
- 首次使用时需要联网下载模型

## 安装

```bash
npm install
```

## 开发运行

```bash
npm run tauri dev
```

## 构建

```bash
npm run tauri build
```

## 测试与 CI

```bash
npm run test        # 前端单元测试 (Vitest)
npm run test:rust   # Rust 单元测试
npm run ci          # 本地完整 CI：build + test + cargo test/check
```

推送至 `main` 或提交 PR 时，GitHub Actions 会自动执行编译与测试（见 `.github/workflows/ci.yml`）。

构建产物默认位于：

```text
src-tauri/target/release/
```

发布安装包建议使用：

```bash
npm run build:installer
```

该脚本会在 Tauri 生成 NSIS 安装包后，补充卸载时清理 `resources/asr` 的逻辑，确保首次启动下载的模型文件也会被删除。

## 项目结构

```text
src/                         React 前端
src/hooks/                   SenseVoice 音频采集与 WebSocket 连接
src/components/              胶囊 UI 组件
public/sensevoice-audio-worklet.js
                             麦克风音频重采样与分帧
src-tauri/                   Tauri / Rust 桌面壳
```

## 说明

安装包会携带 SenseVoice sidecar 运行时，但不会内置大型 ASR 模型。首次点击胶囊开始识别时，应用会检查本地模型是否存在；如果缺失，会下载 `model.onnx` 到随包的 `resources/asr/senseVoice/model/` 目录，然后自动启动 `senseVoice.exe --server`。

客户端默认连接：

```text
ws://127.0.0.1:7999/ws
ws://127.0.0.1:7999/audio-stream
```

Windows 安装包使用 NSIS，并默认安装到当前用户目录，便于首次启动时写入模型文件。如果用户选择安装到需要管理员权限的目录，模型下载可能需要以管理员身份运行。
