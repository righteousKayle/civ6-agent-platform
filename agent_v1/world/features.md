# 编码表 xw.agent.v1.0

实体按全局、当前可见实体、近期事件、计划、未决请求、里程碑排列。0 起始，编号和动作键都留在张量外。数值用 asinh(x)/8，每个值后跟缺失位，缺失为 (0,1)。类别用四次带符号特征哈希，可能碰撞。仅编码 api.py 的 LABELS 和列明的字段。接实机需要检查动作可区分率与词表缺口。

- 状态列 0–67 按 FIELDS 的 34 项成对排列，68 为可见时间差，69 为历史位。70–95 为角色、类别及阻塞原因，实体行最后两项替换为计划对象和未决发起者。
- 动作列 0–13 按 x、y、quantity、cost、amount、duration、slot 成对排列。14 为查询，15 为有目标，16–31 是目标状态前 16 列，32–63 为命令和类别。verb_index 依次为 unknown、set_production、end_turn、research、policy、buy、move、attack、spread、diplomacy、project、wait、query。
- 枚举结果来自环境。make_actions 以发起者、命令、规范参数构造语义键。已有不透明键原样保留并复核语义唯一。不得根据候选好坏截断。不可见实体只允许由过去的已确认事件表达。

新增命令编号 13 至 18 依次对应 civic、set_policy_slot、move_unit、melee_attack、ranged_attack、air_attack。原编号保持不变。
