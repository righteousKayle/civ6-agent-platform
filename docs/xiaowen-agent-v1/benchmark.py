"""Optional CUDA sizing test. No game, database, downloaded model or training data."""
import time

import torch
from torch import nn


class SizingModel(nn.Module):
    def __init__(self):
        super().__init__()
        self.state = nn.Linear(96, 320)
        self.act = nn.Sequential(nn.Linear(64, 320), nn.SiLU(), nn.Linear(320, 320))
        layer = nn.TransformerEncoderLayer(320, 8, 1280, 0.0, 'gelu',
                                           batch_first=True, norm_first=True)
        self.base = nn.TransformerEncoder(layer, 6, enable_nested_tensor=False)
        self.norm = nn.LayerNorm(320)
        self.value = nn.Sequential(nn.Linear(320, 128), nn.SiLU(), nn.Linear(128, 1))
        self.policy = nn.Linear(320, 320)

    def forward(self, state, action):
        h = self.norm(self.base(self.state(state))[:, 0])
        logits = (self.act(action) @ self.policy(h).unsqueeze(-1)).squeeze(-1)
        return logits / 320**.5, self.value(h)


def batch(n):
    return (torch.randn(n, 256, 96, device='cuda'), torch.randn(n, 128, 64, device='cuda'),
            torch.randint(128, (n,), device='cuda'), torch.rand(n, 1, device='cuda'))


def main():
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        raise SystemExit('Needs a BF16-capable CUDA device and a compatible PyTorch installation.')
    if torch.cuda.mem_get_info()[0] < 3 * 2**30:
        raise SystemExit('GPU in use. Try again when idle.')
    torch.manual_seed(123)
    net = SizingModel().cuda()
    print(torch.cuda.get_device_name(), torch.__version__)
    print('parameters', sum(p.numel() for p in net.parameters()))
    opt = torch.optim.AdamW(net.parameters(), lr=1e-4, fused=True)
    s, a, p, v = batch(32)

    def step():
        opt.zero_grad(set_to_none=True)
        with torch.autocast('cuda', dtype=torch.bfloat16):
            logits, q = net(s, a)
            loss = nn.functional.cross_entropy(logits, p) + nn.functional.binary_cross_entropy_with_logits(q, v)
        loss.backward()
        opt.step()
        return loss

    for _ in range(5):
        step()
    torch.cuda.synchronize()
    torch.cuda.reset_peak_memory_stats()
    start = time.perf_counter()
    for _ in range(25):
        loss = step()
    torch.cuda.synchronize()
    elapsed = time.perf_counter() - start
    assert torch.isfinite(loss)
    print('step ms', elapsed * 1000 / 25, 'rows/s', 800 / elapsed)
    print('allocated GiB', torch.cuda.max_memory_allocated() / 2**30,
          'reserved GiB', torch.cuda.max_memory_reserved() / 2**30)

    net.eval()
    s, a, _, _ = batch(1)
    with torch.inference_mode(), torch.autocast('cuda', dtype=torch.bfloat16):
        for _ in range(5):
            net(s, a)
        torch.cuda.synchronize()
        start = time.perf_counter()
        for _ in range(50):
            net(s, a)
        torch.cuda.synchronize()
        print('single forward ms', (time.perf_counter() - start) * 1000 / 50)


if __name__ == '__main__':
    main()
