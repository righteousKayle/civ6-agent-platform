# C · agent-v1/data

接口在 api.py，select 额外返回逐原因计数。teacher.packet 生成离线 Qwen 待标注包，feedback 接受人的建议、教师示范和事后假设，实际回执需由执行器记录。无模型服务。8 项通过。

`python3 -m agent_v1.data.demo "$(mktemp -d)/samples"` 可生成合成 5 步、BC 1 条、pair 1 条、PPO 2 条、value 2 条及清单。testing.examples 与生产通道严格分离。调用者负责验证地图祖先清单和真实局首边界，本线检查传入批次内跨区、步序、终局与身份。

## 复现

```sh
python3 -m unittest discover -s agent_v1/data/tests -p 'test_*.py'
```

仅离线 CPU 合成验证，协议 xw.agent.v1.0。实机交接和真实指标待验。交接给 I 集成。

后续加固后 10 项通过。rollout 从 step=0 开始或首条带 meta.episode_start=true，后续步不得重复首标。拒绝截头轨迹、伪装的代选和带未来时间的历史。
