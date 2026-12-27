# A · agent-v1/world

提供 api.encode、make_actions、advance、snapshot、restore、QueryCache，列定义在 features.md。7 项测试，10 类 100 个合成场景映射 100 个，缺口 0。运行 `python3 -m agent_v1.world.coverage --output /tmp/coverage.json`，可另加 --records 指定脱敏开发 JSONL。用 `encode(json.load(open("docs/xiaowen-agent-v1/examples/turn.json"))["input"])` 获得非随机样本。合法集合依赖游戏适配器，未知类别散列和未覆盖数值需在真实语料上复查。

## 复现

```sh
python3 -m unittest discover -s agent_v1/world/tests -p 'test_*.py'
```

仅离线 CPU 合成验证，协议 xw.agent.v1.0。实机交接和真实指标待验。交接给 I 集成。

补充第 8 项测试与覆盖报告。encoded_collisions 列出动作键不同、编码相同的合法选项，unknown_verbs 单列词表外命令，真实回放先检查这两个数。
