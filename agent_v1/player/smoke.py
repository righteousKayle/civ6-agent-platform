"""Small reproducible memorization test, never used as gameplay evidence."""

import runpy, time, json, argparse
import torch
from .api import build_model, collate, save


def train(steps=40):
    fixture = runpy.run_path("docs/xiaowen-agent-v1/examples/batch.py")["encoded"]
    batch = collate([fixture(3, seed=i) for i in range(32)])
    targets = torch.arange(32) % 2
    model = build_model(7)
    opt = torch.optim.AdamW(model.parameters(), lr=0.0001)
    start = time.monotonic()
    report = {
        "synthetic": True,
        "device": "cpu",
        "parameters": sum(p.numel() for p in model.parameters()),
    }
    for i in range(steps + 1):
        out = model(batch)
        loss = torch.nn.functional.cross_entropy(out["logits"], targets)
        accuracy = float((out["logits"].argmax(-1) == targets).float().mean())
        row = dict(step=i, loss=float(loss.detach()), accuracy=accuracy)
        if i == 0:
            report["initial"] = row
        if i == steps or (accuracy == 1 and loss.item() < 0.01):
            report["final"] = row
            break
        opt.zero_grad()
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 0.5, error_if_nonfinite=True)
        opt.step()
    report["seconds"] = time.monotonic() - start
    return model, report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--save")
    args = parser.parse_args()
    model, report = train()
    print(json.dumps(report))
    if report["final"]["accuracy"] < 1:
        raise SystemExit("memorization failed")
    if args.save:
        save(model, args.save)
