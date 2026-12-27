# D · 模仿、偏好、价值与 PPO 训练

**首轮任务**　交付可独立用 CPU 数值检查的训练器，默认不做长训练。

| 约束 | 本线负责 |
|---|---|
| 独立工作区 | `/home/guanxuxu/workspace/civ6-ai-agent-v1/trainer` |
| 本地分支 | `agent-v1/trainer` |
| 方案位置 | [固定方案](../README.md) 模块 13，覆盖 P3、P4、P5 的离线部分 |
| 唯一写入范围 | `agent_v1/trainer/`，包括 `HANDOFF.md` |
| 建议文件 | api.py、losses.py、gae.py、runner.py、tests/ |
| 输入 | examples/batch.py 的 tiny_batch()。用自己目录内的小网络和手算轨迹代替 B 和 C 未合入的代码。 |

先读 [接口约定](../CONTRACT.md) 和 [开工总表](../START.md)。本轮从零写，入口放在 `agent_v1/trainer/api.py`。不要改共享文件、其他模块、根目录依赖或 `agent_v1/__init__.py`。不依赖其他工作区的未合并实现。只用 CPU、临时目录和模拟数据，不启动 Qwen、数据库、游戏或其他服务，不推送。

## 按顺序实现

1. 实现合法掩码、按稳定键对齐后的交叉熵、价值预测损失、同一局面两项偏好损失。训练指标必须记录每类有效样本数和没有更新的原因。
2. 实现按游戏回合计算的 GAE。终局胜 1、负 0，γ=1，同回合 λ=1，跨回合为 0.97 的回合差次方。中断局不能作为负例。
3. 实现 PPO 概率重算、冻结采样版本校验、优势、比值、裁剪、KL 守卫和回滚。拒绝 teacher、人工、强制分支、历史版本、掩码变化和缺失行为概率。
4. 实现可复现配置、按地图等权、随机种子、父权重标识和训练报告。单次只产 candidate，不能写 stable。先只运行小规模离线试验。 初值按方案第 3.4 节，PPO 比值裁剪 0.1、最多两轮、梯度范数上限 0.5、平均 KL 超过 0.015 回退。CPU 测试使用 FP32。
5. 提供接入 B 和 C 的适配说明。联调时使用同一批输入做无更新重算、单步反传、保存重载、数值越界回退。

## 必须通过的用例

- [ ] 样本首行合法项得分相同，非法项原始分高，正确的 BC 损失仍应为 ln(2)。偏好样本交换顺序检查梯度方向。
- [ ] 两次同回合动作接一次跨回合动作，手算值与程序一致。旧新权重相同时 PPO 比值为 1，KL 超限时父版保持不变。
- [ ] 掩码错位、跨局乱序、非有限数值必须明确失败。PPO 全胜或全败批次应标记信号不足并跳过更新。

## 开工和交付命令

先定位并检查，退出码非零时先纠正目录或分支。不要把别的分支强制切走。

```sh
cd /home/guanxuxu/workspace/civ6-ai-agent-v1/trainer
python3 docs/xiaowen-agent-v1/verify.py D
```

从仓库根运行测试。共用样本可用 `runpy.run_path("docs/xiaowen-agent-v1/examples/batch.py")` 读取。测试使用标准库 unittest。下列测试和交接文件由本线创建，零用例不能算通过。

```sh
CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2 "$HOME/project/anaconda3/envs/rt_agent/bin/python" -m unittest discover -s agent_v1/trainer/tests -p 'test_*.py'
python3 docs/xiaowen-agent-v1/verify.py D
git diff --check
git status --short
```

## 交接

交 I、E 一份离线训练清单、候选权重生成与验证命令。正式 GPU 训练等集成统一调度。

按总表模板写 `agent_v1/trainer/HANDOFF.md`。检查暂存文件只属于本线，执行 `git diff --cached --check`，只提交本线代码、测试及说明到当前本地分支。提交后再次执行开工检查并回报提交哈希、测试数量、复现命令、未验证项。无真实证据的结论标为未测。
