# E · agent-v1/judge

api.compare、autonomy、exam 返回有效性、判决、统计和异常证据。6 项测试覆盖 7 组统计边界、作弊和缺局、神级分组、合成发布拒绝、历史版本回退和 HTML 转义。运行 `python3 -m agent_v1.judge.report "$(mktemp -d)"` 可生成合成离线报告。

registry.Ledger 只操作指定的本地 SQLite 文件，默认内存。正式评测需独立登记存档、环境、设置摘要、起止时间戳和恢复预算，先注册再一次性结算。评测与开发登记必须物理隔离，本地登记不具备操作真实模型权重权限。

## 复现

```sh
python3 -m unittest discover -s agent_v1/judge/tests -p 'test_*.py'
```

仅离线 CPU 合成验证，协议 xw.agent.v1.0。实机交接和真实指标待验。交接给 I 集成。
