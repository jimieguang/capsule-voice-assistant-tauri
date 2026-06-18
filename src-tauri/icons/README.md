# 图标文件说明

Tauri 打包需要图标文件。请将以下文件放在这个目录中：

## 必需文件

- **icon.ico** - Windows 图标文件（必需）

## 可选文件

- icon.icns - macOS 图标文件
- 32x32.png - 小图标
- 128x128.png - 中等图标
- 128x128@2x.png - 高分辨率图标

## 快速创建图标

### 方法一：使用在线工具

1. 准备一个 PNG 图片（至少 512x512 像素）
2. 访问在线转换工具：
   - https://www.icoconverter.com/
   - https://convertio.co/zh/png-ico/
3. 上传 PNG 图片，下载 ICO 文件
4. 重命名为 `icon.ico` 并放到这个目录

### 方法二：使用 Tauri CLI（如果有 app-icon.png）

在项目根目录运行：
```bash
npm run tauri icon
```

### 方法三：临时解决方案

如果只是想快速测试，可以：
1. 找一个任意的 ICO 文件
2. 重命名为 `icon.ico`
3. 放到这个目录

## 注意事项

- 图标文件需要存在才能编译
- 开发模式（`tauri dev`）可以暂时不需要图标
- 打包（`tauri build`）必须有图标文件
