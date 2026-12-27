# A · 状态、动作与记忆

**首轮任务**　交付确定性的世界编码器、合法动作枚举接口、局内记忆和覆盖报告。

| 约束 | 本线负责 |
|---|---|
| 独立工作区 | `/home/guanxuxu/workspace/civ6-ai-agent-v1/world` |
| 本地分支 | `agent-v1/world` |
| 方案位置 | [固定方案](../README.md) 模块 02、03、04，覆盖 P1 的离线部分 |
| 唯一写入范围 | `agent_v1/world/`，包括 `HANDOFF.md` |
| 建议文件 | api.py、features.md、coverage.py、memory.py、fixtures/、tests/ |
| 输入 | examples/turn.json 的 input，另造 100 个场景。不要让编码器读取整个带答案的记录。 |

先读 [接口约定](../CONTRACT.md) 和 [开工总表](../START.md)。本轮从零写，入口放在 `agent_v1/world/api.py`。不要改共享文件、其他模块、根目录依赖或 `agent_v1/__init__.py`。不依赖其他工作区的未合并实现。只用 CPU、临时目录和模拟数据，不启动 Qwen、数据库、游戏或其他服务，不推送。

## 按顺序实现

1. 先实现 encode 和 advance。校验观测编号、回合、缺失位、坐标和已知时间。0 和 null 分别编码，历史敌情不作为当前可攻击实体。
2. 建立对象、动作、参数的稳定键和冻结词表。识别重复项、禁用项、被截断枚举及无候选，不能按人工策略决定哪些选项值得给模型。 只读查询与会改变游戏的动作分开标记，同一快照重复查询要能命中缓存。
3. 按 96 维状态、64 维动作完成变长编码。列清每一维定义、归一化、时间位和未知位。完整动作数超过 128 时能保留末项。
4. 实现最近八回合事件、长期计划与未结算请求的序列化和恢复。新局清空，读档不带入其他分支信息。
5. 覆盖生产、科技和政策、经济购买、移动与战斗、宗教、外交、胜利进度、计划中断、异常回执、终局，每类 10 例。分开报告合成测试与未来真实抽查。

## 必须通过的用例

- [ ] 变化未来结果、隐藏信息、随机存档名，不影响当前编码。候选乱序后按键比较应一致。
- [ ] 同一事件重复送达不会重复扣款。排队不等于到达。目标失效、零候选、非法键与 129 个候选均有用例。
- [ ] 输出 coverage.json，列出按动作族的可见、缺测、缺失、历史动作可映射数。不得把 100 个合成场景描述成实机覆盖。

## 开工和交付命令

先定位并检查，退出码非零时先纠正目录或分支。不要把别的分支强制切走。

```sh
cd /home/guanxuxu/workspace/civ6-ai-agent-v1/world
python3 docs/xiaowen-agent-v1/verify.py A
```

从仓库根运行测试。共用样本可用 `runpy.run_path("docs/xiaowen-agent-v1/examples/batch.py")` 读取。测试使用标准库 unittest。下列测试和交接文件由本线创建，零用例不能算通过。

```sh
python3 -m unittest discover -s agent_v1/world/tests -p 'test_*.py'
python3 docs/xiaowen-agent-v1/verify.py A
git diff --check
git status --short
```

## 交接

把 features.md、100 例覆盖结果及一个非随机 Encoded 交给 B 和 I。等 P0 提供真实记录后才做实机覆盖审计。

按总表模板写 `agent_v1/world/HANDOFF.md`。检查暂存文件只属于本线，执行 `git diff --cached --check`，只提交本线代码、测试及说明到当前本地分支。提交后再次执行开工检查并回报提交哈希、测试数量、复现命令、未验证项。无真实证据的结论标为未测。
