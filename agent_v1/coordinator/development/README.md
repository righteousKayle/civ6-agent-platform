# V1 开发局教学

从集成仓库根目录运行。使用已有 PyTorch 环境，游戏桥接默认连接本机 8766，教练使用显式指定的本地 Qwen 服务。每个教学库使用新目录，登记地图族、分区、环境版本及局号。局号与游戏 session 一一绑定，重新开局或读档时核对地图祖先。原始库只保存开发局数据。

§§§sh
export CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2
py="$HOME/project/anaconda3/envs/rt_agent/bin/python"
root=.civ6-ai/v1-lessons/new-session
"$py" -m agent_v1.coordinator.development "$root" init
"$py" -m agent_v1.coordinator.development "$root" status
"$py" -m agent_v1.coordinator.development "$root" capture research --family map-01 --episode game-01 --environment env-01 --split train
"$py" -m agent_v1.coordinator.development "$root" teach --url http://127.0.0.1:18869/v1 --limit 1
§§§

以上教学端口是本地测试实例，启动后以实际地址为准。capture 获取当前可见局面和一个决策范围。civic 和 research 使用全局候选，production 与 policy 需带 --subject 城市或槽位编号。unit 使用单位编号，合并游戏提供的单位指令、可达格与攻击候选，并读取附近可见地块。当前可执行建城和移动，建城需同时观察到开拓者消失和同坐标城市出现。movement 与 attack 使用单位编号。候选集合只代表选定范围。attack 仅供只读分析，实机击杀等效果需要战斗事件证明。执行前检查当前 session、回合、候选、合法性与目标。当前游戏的控制者必须独占实机。

§§§sh
"$py" -m agent_v1.coordinator.development "$root" human "$qid" "$key"
"$py" -m agent_v1.coordinator.development "$root" submit "$qid" --source teacher
"$py" -m agent_v1.coordinator.development "$root" pending
"$py" -m agent_v1.coordinator.development "$root" reconcile "$qid"
"$py" -m agent_v1.coordinator.development "$root" fit "$root/first-student" --steps 12
"$py" -m agent_v1.coordinator.development "$root" shadow "$qid" "$root"/first-student/candidate-*/model.pt
§§§

qid 取 capture 输出。human 可提交用户自己的建议，key 取合法候选键。submit 是唯一的实机写入入口，使用 --source human 或 teacher。只有 train 局允许提交。先持久化请求再执行，重复调用会被挡住。pending 查看未结请求，reconcile 只读核验，等待状态变化后可再次核验。丢失提交响应时保留 unknown，需核实原请求。训练只使用已确认的真实示范，dev 中的老师建议仅用来算留出模仿准确率。模型加载会比对训练渠道和权重摘要。默认使用 CPU 单批最多 32 条，当前每步独立初始化优化器。合成库仅供本地训练测试。

首次试验为本机 Qwen4-35B-A3B Compact 的 12 条合成问题，其中 8 条用于训练，4 条用于留出检查。12 次更新后留出选择准确率从 1/4 到 4/4。四个领域各只有一个留出问题，候选在同领域内重复，棋力待实机检验。此入口目前按单步运行，连续完整对局需要接入完整候选、终局和恢复协议。
