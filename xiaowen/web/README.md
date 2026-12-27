# 小文 V1 控制台

在仓库根目录运行，使用安装了 PyTorch 的 Python 环境。开发和生产构建都通过 V1 的 Python API 读取本地教学数据。

§§§sh
npm --prefix xiaowen/web ci
npm --prefix xiaowen run build
CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2 python -m agent_v1.web
§§§

打开 http://127.0.0.1:8771 。本地可用 §npm --prefix xiaowen run dev:web§ 启动 Vite，API 转发到 8771。可用 §--data§ 指定教学根目录，默认是 §.civ6-ai/v1-lessons§。首次运行自动创建空开发库。右上角切换库。教学示范、模型报告和裁判登记均保留原始来源。Web 读取 §.civ6-ai/v1-judge.sqlite§ 的裁判登记和 §.civ6-ai/offline-*/judge/report.json§ 的合成测试。

- 教学工作台会探测本机 MCP 与 Qwen 服务。§--bridge§ 默认指向 §http://127.0.0.1:8766/mcp§，§--coach§ 默认指向 §http://127.0.0.1:18869/v1§，§--model§ 默认使用 §qwen4-35b-a3b-compact§。点刷新可重新获取当前可用的决策范围及对象。采集前填写地图族、局号、环境版本和分区。同地图族沿用同一分区。
- 默认开放读取、人工选择、教练标注、回执核验、影子推理与训练。实机移交后可用 §--allow-submit§ 启动单步教学提交。只能在训练图中执行已标注的合法动作，提交后使用核验原请求检查游戏变化。单位决策包含移动、建城、驻防等游戏候选。移动和建城可提交教学，其他单位行为仅提供观察与标注。未知请求保留原请求号。
- 模型训练使用行为克隆。真实训练取已确认示范，开发验证取留出图的教练选择。合成训练限于合成库。模型报告、权重和训练数据留在本地。评测页面展示裁判结果，正式登记与结算由独立裁判执行。

[单步教学协议](../../agent_v1/coordinator/development/README.md) · [完整架构](../../docs/xiaowen-agent-v1/README.md)
