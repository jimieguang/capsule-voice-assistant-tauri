此目录为 senseVoice 模型目录。按当前默认配置，运行时至少需要以下文件：
  - model.onnx 和/或 model_q8.onnx
  - tokens.txt
  - silero_vad.onnx

仅启用 speaker embedding 时还需要：
  - 3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx

请将你已有的模型文件放入此处，或运行上级目录中的 setup_model.ps1 从指定路径自动复制运行所需模型文件。

默认复制源路径：C:\Users\a\Desktop\sherpa-onnx-sense-voice-small
若 VAD / speaker embedding 模型不在同一目录，可在 setup_model.ps1 中额外使用 -VadSource 和 -SpeakerSource。
