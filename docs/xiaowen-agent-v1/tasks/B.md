# B · 玩家模型与计划

**首轮任务**　交付可训练、可保存、可重载的 PyTorch 玩家。只按输入决定，不接游戏。

| 约束 | 本线负责 |
|---|---|
| 独立工作区 | `/home/guanxuxu/workspace/civ6-ai-agent-v1/player` |
| 本地分支 | `agent-v1/player` |
| 方案位置 | [固定方案](../README.md) 模块 05、06、07，覆盖 P2 的离线部分 |
| 唯一写入范围 | `agent_v1/player/`，包括 `HANDOFF.md` |
| 建议文件 | api.py、network.py、planning.py、inference.py、tests/ |
| 输入 | examples/batch.py 的 encoded(3) 和 encoded(129)。先用 CPU 完成小测试，不必等 A 完成特征词表。 |

先读 [接口约定](../CONTRACT.md) 和 [开工总表](../START.md)。本轮从零写，入口放在 `agent_v1/player/api.py`。不要改共享文件、其他模块、根目录依赖或 `agent_v1/__init__.py`。不依赖其他工作区的未合并实现。只用 CPU、临时目录和模拟数据，不启动 Qwen、数据库、游戏或其他服务，不推送。

## 按顺序实现

1. 实现 build_model、collate、可求导 forward 和 decide。先以 6 层、320 维、8 个注意力头、前馈宽 1280、共享主干为默认。批量变长，正确处理状态和动作填充。
2. 实现基于实体和记忆的计划头，输出保持、创建、修订或取消，以及目标、预期指标与复核回合。首轮确定性，不能手写领域优先级。计划作为输入影响行动，不删合法候选。
3. 实现动作头和价值头。只屏蔽非法动作，合法叶子概率之和为 1，概率与键对齐。分支大于 128 时可分块计算。模型输出与训练目标按契约对接。 先对发起者、再对命令、最后对参数归一化，每层使用合法子树，按公共契约展平。
4. 实现探索采样和确定性评估两种路径、权重与配置保存重载、只读影子推理。提供可选的辅助预测输出并标记未校准。 保留只读查询出口。计划目标用 entity_ids 映射，不能将 ID 数值作为特征。
5. 做 32 个无冲突样例过拟合测试。验证计划开关与记忆开关可独立关闭，便于 I 做消融。记录模型参数、耗时和设备。

## 必须通过的用例

- [ ] 打乱动作顺序后按键的概率一致。非法候选即使获得最大原始分数也永不被选中。全非法返回 refresh。
- [ ] 验证单条、变长批量、129 项末尾可达、同权重重载可重算概率、缺测与目标消失。交 32 例的拟合前后损失与准确率。
- [ ] 合成输入测得的延迟只标合成。1,000 条真实局面 P95 目标待交接后另报。

## 开工和交付命令

先定位并检查，退出码非零时先纠正目录或分支。不要把别的分支强制切走。

```sh
cd /home/guanxuxu/workspace/civ6-ai-agent-v1/player
python3 docs/xiaowen-agent-v1/verify.py B
```

从仓库根运行测试。共用样本可用 `runpy.run_path("docs/xiaowen-agent-v1/examples/batch.py")` 读取。测试使用标准库 unittest。下列测试和交接文件由本线创建，零用例不能算通过。

```sh
CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2 "$HOME/project/anaconda3/envs/rt_agent/bin/python" -m unittest discover -s agent_v1/player/tests -p 'test_*.py'
python3 docs/xiaowen-agent-v1/verify.py B
git diff --check
git status --short
```

## 交接

交给 D 与 I 一个可加载的小测试权重生成命令、模型配置及输出样例。第一轮禁止注册后台服务或与另一个会话争用 GPU。

按总表模板写 `agent_v1/player/HANDOFF.md`。检查暂存文件只属于本线，执行 `git diff --cached --check`，只提交本线代码、测试及说明到当前本地分支。提交后再次执行开工检查并回报提交哈希、测试数量、复现命令、未验证项。无真实证据的结论标为未测。
