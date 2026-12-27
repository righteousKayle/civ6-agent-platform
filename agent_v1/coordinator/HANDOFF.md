# I · agent-v1/integration

[完整运行命令和产物](README.md)。集成分支已合并 A 716956df、B 170f8b71、C 7fae9211、D 1c1ebd0f、E d0e4118e。联调直接导入五个模块。公共模型、初始数据结构及统计标准保持冻结。另有模拟执行器、写前持久化、预算、独占锁、重连、单步可追溯判决和计划消融。

`CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2 "$HOME/project/anaconda3/envs/rt_agent/bin/python" -m agent_v1.coordinator.verify` 全部 56 项通过，分别为 8、7、10、9、6、16 项。离线默认网络 7,918,435 参数，32 例 17 次更新后 100% 拟合。四个目标通过独立单批更新，PPO 同权重概率比为 1，异常更新回退。影子决定无实机回执，合成结果不可发布。

尚需 P0 交接。后续先核验真实回放和历史动作可定位率，再验证学生独立完成游戏。未连实机、未调用真实 Qwen，实机效果未知。

## 复现

```sh
CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2 "$HOME/project/anaconda3/envs/rt_agent/bin/python" -m unittest discover -s agent_v1/coordinator/tests -p 'test_*.py'
```

仅离线 CPU 合成验证，协议 xw.agent.v1.0。实机交接和真实指标待验。
