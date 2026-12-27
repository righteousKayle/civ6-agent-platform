# B · agent-v1/player

入口 api.build_model、collate、decide、save 和 load。输入为 Encoded，输出为 decision，query 只读。主干 6×320、8 头、FF 1280，含计划和预测头实测 7,918,435 参数。7 项通过。运行 `CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2 "$HOME/project/anaconda3/envs/rt_agent/bin/python" -m agent_v1.player.smoke --save /tmp/xw-synthetic.pt`。合成 32 例准确率从 53.125% 到 100%，17 步交叉熵从 0.69594 到 0.00941，CPU 约 0.70 s。没有实机胜率或校准证据。

按层归一化后输出联合 logp，决策采用确定性软计划条件，开关为 build_model 的 plan 和 memory 参数。未来预测行是 10、20、40 回合，列是城市数、科研、文化、金币、失城、对手进度。默认未校准。检查点需单独保留来源清单。

## 复现

```sh
CUDA_VISIBLE_DEVICES='' OMP_NUM_THREADS=2 "$HOME/project/anaconda3/envs/rt_agent/bin/python" -m unittest discover -s agent_v1/player/tests -p 'test_*.py'
```

仅离线 CPU 合成验证，协议 xw.agent.v1.0。实机交接和真实指标待验。交接给 I 集成。
