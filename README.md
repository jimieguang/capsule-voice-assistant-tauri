# ASR-Tauri

一个基于 Tauri、React 和 SenseVoice 的桌面悬浮语音识别胶囊 Demo。

## 功能

- 桌面悬浮胶囊窗口
- 点击展开后采集麦克风音频
- 通过 WebSocket 将音频发送给 SenseVoice 服务
- 实时显示 partial 文本，并在 final 后固化识别结果
- 支持透明窗口、置顶显示和鼠标穿透区域控制

## 环境要求

- Windows 10+
- Node.js 18+
- Rust 1.70+
- 已启动的 SenseVoice WebSocket 服务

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

构建产物默认位于：

```text
src-tauri/target/release/
```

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

本项目只包含 Tauri 客户端。语音识别能力依赖外部 SenseVoice 服务端，运行前需要先启动服务端。

客户端默认连接：

```text
ws://127.0.0.1:7999/ws
ws://127.0.0.1:7999/audio-stream
```
