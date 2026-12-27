# C · 轨迹、教师与分支

**首轮任务**　交付从空库开始的离线数据管线、示范协议和同档分支判定。

| 约束 | 本线负责 |
|---|---|
| 独立工作区 | `/home/guanxuxu/workspace/civ6-ai-agent-v1/data` |
| 本地分支 | `agent-v1/data` |
| 方案位置 | [固定方案](../README.md) 模块 10、11、12，覆盖 P1、P3、P4 的离线部分 |
| 唯一写入范围 | `agent_v1/data/`，包括 `HANDOFF.md` |
| 建议文件 | api.py、partitions.py、teacher.py、branches.py、examples.py、tests/ |
| 输入 | examples/turn.json 及自己合成的事件链。所有第一轮数据都要标 synthetic=true。教师先用本地固定响应替身。 |

先读 [接口约定](../CONTRACT.md) 和 [开工总表](../START.md)。本轮从零写，入口放在 `agent_v1/data/api.py`。不要改共享文件、其他模块、根目录依赖或 `agent_v1/__init__.py`。不依赖其他工作区的未合并实现。只用 CPU、临时目录和模拟数据，不启动 Qwen、数据库、游戏或其他服务，不推送。

## 按顺序实现

1. 实现 validate_event、partition、examples。核对请求与决策前观测、动作键、合法性、执行状态及分支祖先。按地图族先分区再切片。任何跨区重复必须拒绝。
2. 依次支持人工偏好、Qwen 示范和学生实际行为。教师只得到当时可见输入和候选，输出键、计划、预期与适用条件。事后点评仅生成待测假设。
3. 为 BC、价值、偏好、PPO 分别建选择器和排除理由。自主演示与人工演示要区分。合成数据只进测试通道，生产入口默认拒绝。 提供 testing.examples 保留合成标记。单独记录未执行的当时建议，不能伪造回执或给事后建议打示范标签。
4. 编写同一存档两分支验收和复盘逻辑。核对状态、历史记忆、冻结续局策略、首步选择和终局。恢复、无效、同胜同负都不能伪造强偏好。
5. 提供 JSONL 导入导出、去重、确定性抽样和来源计数。先离线生成 Qwen 待标注包，不自动调用任何服务。

## 必须通过的用例

- [ ] 同图跨分区、终局泄漏、重复请求、动作未确认、假示范和非法键均被拦下。不存在标签和负例不能混为一谈。
- [ ] 教师样本可进 BC，不得进入 PPO。反事实强制首步、人工干预、非本轮模型、无 logp、未完成局不能进入 PPO。
- [ ] 相同结果给零强偏好，胜负不同按获胜分支定方向。提供四种输出样例和逐原因数量。

## 开工和交付命令

先定位并检查，退出码非零时先纠正目录或分支。不要把别的分支强制切走。

```sh
cd /home/guanxuxu/workspace/civ6-ai-agent-v1/data
python3 docs/xiaowen-agent-v1/verify.py C
```

从仓库根运行测试。共用样本可用 `runpy.run_path("docs/xiaowen-agent-v1/examples/batch.py")` 读取。测试使用标准库 unittest。下列测试和交接文件由本线创建，零用例不能算通过。

```sh
python3 -m unittest discover -s agent_v1/data/tests -p 'test_*.py'
python3 docs/xiaowen-agent-v1/verify.py C
git diff --check
git status --short
```

## 交接

给 D、E、I 提供可独立生成的脱敏 JSONL 样例、数据清单和排除报告。P0 交接前不读写实机数据库。

按总表模板写 `agent_v1/data/HANDOFF.md`。检查暂存文件只属于本线，执行 `git diff --cached --check`，只提交本线代码、测试及说明到当前本地分支。提交后再次执行开工检查并回报提交哈希、测试数量、复现命令、未验证项。无真实证据的结论标为未测。
