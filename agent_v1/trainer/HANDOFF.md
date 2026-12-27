# D · agent-v1/trainer

8 项 CPU 测试通过。api.losses 接 B 的 logits、value_logits，I 从 C 的 chosen_key、other_key 生成索引，另带 legal、weight、outcome。可选计划缺测索引用 -1，辅助目标和掩码同形。api.advantages 只接受同一完整局。runner.update 输入不可变父版、batch、targets 和 C 的 rows，返回候选与报告，runner.export 写新目录。

PPO 同版重算比值 1，故意加大测试学习率触发 KL 回退，父权重摘要保持不变。第一版为单批 1–2 轮 AdamW，真实连续采样、分块显存和版本登记由 I 接入，禁止将合成报告作为晋级证据。

## 复现

```sh
CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2 "$HOME/project/anaconda3/envs/rt_agent/bin/python" -m unittest discover -s agent_v1/trainer/tests -p 'test_*.py'
```

仅离线 CPU 合成验证，协议 xw.agent.v1.0。实机交接和真实指标待验。交接给 I 集成。

模型身份包含网络配置与张量类型，防止相同权重不同记忆开关混入 PPO。9 项通过。
