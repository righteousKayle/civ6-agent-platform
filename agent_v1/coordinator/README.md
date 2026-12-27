# 小文 V1 · 离线开发版

[设计基线](../../docs/xiaowen-agent-v1/README.md) · [协议](../../docs/xiaowen-agent-v1/CONTRACT.md) · [交接](HANDOFF.md)

开发入口位于 `agent-v1/integration`。本版仅访问给定的文件、进程内模型和模拟环境。无游戏写入、无 Qwen 网络调用、无后台服务、无线上发布。不要把合成权重接到实机。原游戏目录保持原样。

## 复现验收

在集成工作区执行。Linux Python 3.10 以上，PyTorch 环境中已有 NumPy。命令为离线 CPU 验证，避免占用实机会话的显卡。每次使用新输出目录。

```sh
cd /home/guanxuxu/workspace/civ6-ai-agent-v1/integration
export CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2
py="$HOME/project/anaconda3/envs/rt_agent/bin/python"
root="$(mktemp -d)"
"$py" -m agent_v1.coordinator.verify
"$py" -m agent_v1.player.smoke
"$py" -m agent_v1.coordinator demo --out "$root/demo"
echo "$root/demo"
```

- `verify` 检查冻结协议、分支以及六个模块全部测试，缺代码、缺测试、出现跳过或失败会退出。
- `smoke` 使用默认 6 层网络拟合 32 条随机合法选择，仅验证模型可训练。
- `demo` 读取公共样本，先确认生产选择器能挡住合成数据。BC 后保存重载，分别从同一学生运行偏好、价值与 PPO，并单独用异常学习率触发回退。后面三项彼此独立，不能理解成三轮连续棋力增长。
- `summary.json` 含父权重和模型配置摘要、输入摘要、代码版本、损失、梯度、KL、改选比例和回退结果。`rollouts.jsonl` 是模型在假环境做出的实际采样，胜负由测试指定。`candidate-*/model.pt` 只保存合成 BC 候选。
- `trace.jsonl` 与 `trace-audit.json` 用 10 条独立模拟单步回执，检查从观测到终局证据的关联。每条都指定失败，以验证完赛与获胜分别统计。不能计入 P0 或 P3 的 10 局。
- `judge/report.html` 使用独立构造的 20 对统计用例，验证单侧判决并拒绝发布。`ablation.json` 只比较留出局面的动作负对数似然。真实计划兑现率、实机胜率和硬件吞吐仍待测。

## 离线文件入口

每行必须是 [单步样本](../../docs/xiaowen-agent-v1/examples/turn.json) 的完整结构。只有 train 区可训练，dev 区供消融验证，compare 和 exam 拒收。本机生成一组带 synthetic=true 的示例可以运行以下命令。

```sh
"$py" -m agent_v1.data.demo "$root/sample"
events="$root/sample/events.jsonl"
"$py" -m agent_v1.coordinator replay --input "$events" --out "$root/replay"
"$py" -m agent_v1.coordinator fit --synthetic --objective bc --input "$events" --out "$root/fit"
"$py" -m agent_v1.coordinator shadow --model "$root"/fit/candidate-*/model.pt --input "$events" --out "$root/shadow"
"$py" -m agent_v1.world.coverage --records "$events" --output "$root/coverage.json"
```

- `replay` 复原输入和**原动作**对应的记忆变化。`shadow` 仅给模型当时的观测，单独输出选择，不借用记录中的真实回执。未传 --model 时按指定 seed 随机初始化。
- `fit` 单次跑一批，--objective 取 bc、pair、value 或 ppo。可用 --model 指定父权重。--synthetic 仅接受合成记录，省略时拒绝合成数据。无可用记录、无胜负对比、概率或掩码错位都不能写出有效 PPO 候选。批量生产训练尚未开启。
- `ablation --input <文件> --out <目录>` 要求同一输入内含不同地图族的 train 和 dev 示范。固定初始化、动作监督、样本和步数，比较有无计划记忆，用按地图平均的成对差值。不要从一个留出局面推断实机增益。
- `agent_v1.data.teacher.packet` 只接受当前可见 input。`feedback` 保存用户或教练给出的建议，带事后信息的意见只进入假设。收集真实示范还需要 P0 提供实际操作回执。
- value 可选辅助标签取同局后 10、20、40 回合首次观测的 state.values，依次为 city_count、science、culture、gold、cities_lost_total、rival_progress。失城标签由累计值是否增加生成。缺字段和缺时间点均不计算该项损失。

## 与 P0 对接时

1. 等当前会话交接脱敏开发快照、环境版本、地图族与控制权状态。原始文件保留，只写适配器。核对单步的观测编号、可见性、数据来源、合法性、稳定动作键、终局和请求号。若回合编号从非零开始，只有确实包含完整局首的 rollout 才能给第一步加 meta.episode_start=true，不能给截取尾段补标。
2. 用 coverage 查未知、缺失、动作混淆与词表外命令。100 个分层实机场景需独立抽样。先测 1,000 次本地前向时延，再接影子记录。没有完成这一层前，离线局面回放成功只说明接口可用。
3. 模拟器断线测试已验证相同请求不重复写入。正式接管前还需实测存读档和断线、整局超时及恢复预算、唯一控制者和停机开关。此包没有真实游戏传输层。
4. 等环境可交接后，专门做 Qwen 开发示范、首个真实学生、教师退出和学生独立验证。真实轨迹入库、祖先分区清单、实机长期自动采样调度和版本发布仍由后续阶段负责。
