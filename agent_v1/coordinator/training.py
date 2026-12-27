"""Offline and production-ready training, calibration, branching, PPO loop, and inference benchmark."""

from collections import defaultdict
from copy import deepcopy
import inspect
import json
import math
from pathlib import Path
import random
import time
import torch

from agent_v1.data import api as data, testing
from agent_v1.data.api import _base, _complete, _pair, _win
from agent_v1.player import api as player
from agent_v1.player.network import METRICS, OPS, WINDOWS
from agent_v1.trainer.api import checked_logp, losses, require, selected
from agent_v1.trainer.runner import digest, export, validate_rollout
from agent_v1.world.api import encode

from .forecast import COLUMNS, HORIZONS, observations
from .pipeline import check_dataset, fingerprint
from .session import persist


def resolve_device(device="cpu", bf16=False) -> tuple[torch.device, bool]:
    """Resolve training/inference device and whether bf16 autocast is enabled."""
    if isinstance(device, torch.device):
        name = str(device)
    elif isinstance(device, str):
        name = device.strip().lower()
    else:
        raise ValueError(f"unsupported device: {device!r}")

    if name == "auto":
        dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    elif name == "cpu":
        dev = torch.device("cpu")
    elif name == "cuda" or name.startswith("cuda:"):
        if not torch.cuda.is_available():
            raise RuntimeError(
                f"CUDA device {name!r} requested but CUDA is not available"
            )
        dev = torch.device(name)
    else:
        raise ValueError(f"unsupported device: {device!r}")

    if not bf16:
        return dev, False
    if dev.type == "cuda":
        return dev, bool(torch.cuda.is_bf16_supported())
    cpu_bf16 = hasattr(torch.cpu, "is_bf16_supported") and bool(
        torch.cpu.is_bf16_supported()
    )
    return dev, cpu_bf16


def _to_device(obj, device: torch.device):
    if isinstance(obj, torch.Tensor):
        return obj.to(device)
    if isinstance(obj, dict):
        return {k: _to_device(v, device) for k, v in obj.items()}
    return obj


def _cast_outputs_fp32(outputs: dict) -> dict:
    out = {}
    for k, v in outputs.items():
        if isinstance(v, torch.Tensor):
            out[k] = v.float()
        elif isinstance(v, dict):
            out[k] = {sk: sv.float() if isinstance(sv, torch.Tensor) else sv for sk, sv in v.items()}
        else:
            out[k] = v
    return out


def _read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _resolve_checkpoint(parent_path) -> tuple[Path, Path | None, Path | None]:
    """Resolve a parent path (model.pt, candidate dir, or run dir) into (model_pt, manifest, report)."""
    p = Path(parent_path)
    if p.is_file():
        manifest = p.parent / "manifest.json"
        return p, (manifest if manifest.is_file() else None), None
    if p.is_dir():
        if (p / "model.pt").is_file():
            manifest = p / "manifest.json"
            return p / "model.pt", (manifest if manifest.is_file() else None), None
        report_file = p / "report.json"
        if report_file.is_file():
            report = _read_json(report_file)
            ident = report.get("candidate_digest")
            if isinstance(ident, str) and len(ident) >= 16:
                cand_dir = p / ("candidate-" + ident[:16])
                if (cand_dir / "model.pt").is_file():
                    manifest = cand_dir / "manifest.json"
                    return (
                        cand_dir / "model.pt",
                        (manifest if manifest.is_file() else None),
                        report_file,
                    )
        candidates = sorted(p.glob("candidate-*/model.pt"))
        if len(candidates) == 1:
            model_pt = candidates[0]
            manifest = model_pt.parent / "manifest.json"
            return (
                model_pt,
                (manifest if manifest.is_file() else None),
                (report_file if report_file.is_file() else None),
            )
    raise FileNotFoundError(f"parent checkpoint not found: {parent_path}")


def _load_parent(parent_path, *, synthetic: bool):
    model_pt, manifest_file, report_file = _resolve_checkpoint(parent_path)
    for meta_file in (manifest_file, report_file):
        if meta_file is not None and meta_file.is_file():
            meta = _read_json(meta_file)
            if "synthetic" in meta and meta["synthetic"] is not synthetic:
                raise ValueError(
                    f"parent channel mismatch: {meta_file.name} has "
                    f"synthetic={meta['synthetic']} vs requested synthetic={synthetic}"
                )
    model = player.load(model_pt)
    if manifest_file is not None and manifest_file.is_file():
        meta = _read_json(manifest_file)
        expected = meta.get("candidate_digest")
        if expected is not None and digest(model) != expected:
            raise ValueError("parent checkpoint digest mismatch")
    return model


def _build_targets_from_encoded(
    rows: list[dict],
    encoded: list[dict],
    batch: dict,
    objective: str,
    *,
    plan_labels: bool = False,
) -> dict:
    def indices(field):
        out = []
        for row, enc in zip(rows, encoded):
            key = row[field]
            keys = enc["action_keys"]
            if keys.count(key) != 1 or not enc["legal"][keys.index(key)]:
                raise ValueError("missing or illegal choice")
            out.append(keys.index(key))
        return torch.tensor(out, dtype=torch.long)

    targets = dict(
        legal=batch["legal"].clone(),
        chosen_index=indices("chosen_key"),
        weight=torch.tensor(
            [float(r.get("weight", 1.0)) for r in rows], dtype=torch.float32
        ),
    )
    if objective == "pair":
        targets["other_index"] = indices("other_key")
    if objective in ("ppo", "value"):
        targets["outcome"] = torch.tensor(
            [float(r["outcome"]) for r in rows], dtype=torch.float32
        )
    if objective == "bc" and plan_labels:
        labels = {k: [] for k in ("op", "metric", "window", "target")}
        for row, enc in zip(rows, encoded):
            plan = row.get("plan") or {}
            target = plan.get("target")
            offset = plan.get("review_turn", -1) - enc["turn"]
            for name, vocab, value in [
                ("op", OPS, plan.get("op")),
                ("metric", METRICS, plan.get("metric")),
                ("window", WINDOWS, offset),
                ("target", enc["entity_ids"], target),
            ]:
                labels[name].append(
                    vocab.index(value) if value is not None and value in vocab else -1
                )
        targets["plan"] = {
            k: torch.tensor(v, dtype=torch.long) for k, v in labels.items()
        }
    return targets


def _encode_rows(rows: list[dict]) -> list[dict]:
    encoded = [encode(r["input"]) for r in rows]
    if any(x.get("status") == "refresh" for x in encoded):
        raise ValueError("incomplete observation")
    return encoded


def _plan_metrics(outputs: dict, targets: dict) -> dict:
    plan_targets = targets.get("plan")
    if not plan_targets:
        return {}
    correct = 0
    total = 0
    extra = {}
    for name, indices in plan_targets.items():
        keep = indices != -1
        cnt = int(keep.sum())
        if cnt > 0:
            preds = outputs["plan"][name][keep].detach().argmax(-1)
            hits = int((preds == indices[keep]).sum())
            extra[f"plan_{name}_acc"] = hits / cnt
            correct += hits
            total += cnt
    if total > 0:
        extra["plan_accuracy"] = correct / total
    return extra


@torch.no_grad()
def _eval_bc_metrics(
    model,
    rows: list[dict] | None,
    *,
    batch_size: int,
    device: torch.device,
    encoded: list[dict] | None = None,
) -> dict | None:
    if not rows:
        return None
    if encoded is None:
        encoded = _encode_rows(rows)
    total = 0
    correct = 0
    nll_sum = 0.0
    for start in range(0, len(rows), batch_size):
        chunk_rows = rows[start : start + batch_size]
        chunk_enc = encoded[start : start + batch_size]
        batch = _to_device(player.collate(chunk_enc), device)
        targets = _to_device(
            _build_targets_from_encoded(
                chunk_rows, chunk_enc, batch, "bc", plan_labels=False
            ),
            device,
        )
        outputs = _cast_outputs_fp32(model(batch))
        logp = checked_logp(outputs, batch["legal"])
        chosen = targets["chosen_index"]
        correct += int((logp.argmax(-1) == chosen).sum())
        nll_sum += float((-selected(logp, batch["legal"], chosen)).sum())
        total += len(chunk_rows)
    return dict(
        count=total,
        accuracy=correct / total,
        nll=nll_sum / total,
    )


def _export_and_verify(candidate, report: dict, out_dir) -> Path:
    directory = Path(out_dir)
    directory.mkdir(parents=True, exist_ok=True)
    candidate_cpu = candidate.cpu().eval()
    cand_digest = digest(candidate_cpu)
    require(report["candidate_digest"] == cand_digest, "candidate digest mismatch")
    folder = directory / ("candidate-" + cand_digest[:16])
    report["checkpoint_path"] = str(folder / "model.pt")
    target = export(candidate_cpu, report, directory)
    reloaded = player.load(target / "model.pt")
    if digest(reloaded) != cand_digest:
        raise ValueError("checkpoint mismatch")
    persist(directory / "report.json", report)
    return target


def _validate_bc_rows(rows: list[dict], *, synthetic: bool, label: str):
    for r in rows:
        if r.get("split") in ("compare", "exam"):
            raise ValueError("sealed evaluation")
        if "synthetic" in r and r["synthetic"] is not synthetic:
            raise ValueError(f"synthetic channel mismatch in {label}")


def train_bc(
    rows,
    out_dir,
    *,
    parent_path=None,
    steps=12,
    batch_size=32,
    lr=1e-4,
    seed=7,
    device="cpu",
    bf16=False,
    synthetic=False,
    book=None,
    dev_rows=None,
    plan_labels=True,
    config=None,
) -> dict:
    """Offline/production behavior cloning with a persistent AdamW optimizer."""
    rows = list(rows)
    dev_list = list(dev_rows) if dev_rows is not None else []
    require(bool(rows), "no eligible demonstration")
    require(type(steps) is int and steps >= 1, "invalid step budget")
    require(type(batch_size) is int and batch_size >= 1, "invalid batch size")
    require(0 < lr < 1, "bad learning rate")
    require(type(synthetic) is bool, "synthetic must be bool")
    _validate_bc_rows(rows, synthetic=synthetic, label="rows")
    _validate_bc_rows(dev_list, synthetic=synthetic, label="dev_rows")

    dev, use_bf16 = resolve_device(device, bf16=bf16)

    if parent_path is not None:
        parent = _load_parent(parent_path, synthetic=synthetic)
    else:
        parent = player.build_model(seed, **(config or {}))
    parent_digest = digest(parent)

    train_encoded = _encode_rows(rows)
    dev_encoded = _encode_rows(dev_list) if dev_list else None

    parent_ref = deepcopy(parent).to(dev).eval()
    candidate = deepcopy(parent).to(dev).eval()

    train_before = _eval_bc_metrics(
        parent_ref, rows, batch_size=batch_size, device=dev, encoded=train_encoded
    )
    dev_before = _eval_bc_metrics(
        parent_ref, dev_list, batch_size=batch_size, device=dev, encoded=dev_encoded
    )

    opt = torch.optim.AdamW(candidate.parameters(), lr=lr)
    rng = random.Random(seed)
    queue: list[int] = []
    history = []
    use_plan = bool(plan_labels and candidate.config.get("plan", True))

    rng_devices = [dev] if dev.type == "cuda" else []
    with torch.random.fork_rng(devices=rng_devices):
        torch.random.default_generator.manual_seed(seed)
        for step_idx in range(steps):
            if not queue:
                queue = rng.sample(range(len(rows)), len(rows))
            idx, queue = queue[:batch_size], queue[batch_size:]
            chunk_rows = [rows[i] for i in idx]
            chunk_enc = [train_encoded[i] for i in idx]
            batch_cpu = player.collate(chunk_enc)
            targets_cpu = _build_targets_from_encoded(
                chunk_rows, chunk_enc, batch_cpu, "bc", plan_labels=use_plan
            )
            batch = _to_device(batch_cpu, dev)
            targets = _to_device(targets_cpu, dev)
            mask = batch["legal"]

            with torch.no_grad():
                old = checked_logp(_cast_outputs_fp32(parent_ref(batch)), mask)

            opt.zero_grad(set_to_none=True)
            with torch.autocast(
                device_type=dev.type, dtype=torch.bfloat16, enabled=use_bf16
            ):
                raw_outputs = candidate(batch)
            outputs = _cast_outputs_fp32(raw_outputs)
            result = losses(outputs, targets, objective="bc")
            result["loss"].backward()
            norm = torch.nn.utils.clip_grad_norm_(
                candidate.parameters(), 0.5, error_if_nonfinite=True
            )
            opt.step()

            with torch.no_grad():
                require(
                    all(torch.isfinite(p).all() for p in candidate.parameters()),
                    "nonfinite parameters",
                )
                post_outputs = _cast_outputs_fp32(candidate(batch))
                current = checked_logp(post_outputs, mask)
                diff = old.masked_fill(~mask, 0) - current.masked_fill(~mask, 0)
                kl = float((old.exp() * diff).sum(1).mean().clamp_min(0))
                changed = float((old.argmax(1) != current.argmax(1)).float().mean())
                p_metrics = _plan_metrics(post_outputs, targets)

            history.append(
                dict(
                    result["metrics"],
                    **p_metrics,
                    step=step_idx + 1,
                    kl=kl,
                    grad_norm=float(norm),
                    changed=changed,
                )
            )

    train_after = _eval_bc_metrics(
        candidate, rows, batch_size=batch_size, device=dev, encoded=train_encoded
    )
    dev_after = _eval_bc_metrics(
        candidate, dev_list, batch_size=batch_size, device=dev, encoded=dev_encoded
    )

    require(digest(parent) == parent_digest, "parent mutated")
    cand_digest = digest(candidate)

    all_rows_for_digest = rows + dev_list
    report = dict(
        objective="bc",
        synthetic=synthetic,
        book=book,
        seed=seed,
        steps=steps,
        batch_size=batch_size,
        lr=lr,
        data_digest=fingerprint(all_rows_for_digest),
        initial=parent_digest,
        parent_digest=parent_digest,
        parent_path=str(parent_path) if parent_path is not None else None,
        candidate_digest=cand_digest,
        status="candidate",
        history=history,
        train_before=train_before,
        train_after=train_after,
        dev_before=dev_before,
        dev_after=dev_after,
        device=str(dev),
        bf16=use_bf16,
        scope="teacher imitation",
    )
    _export_and_verify(candidate, report, out_dir)
    return report


@torch.no_grad()
def _dataset_kl(parent_ref, candidate, encoded: list[dict], batch_size: int, device: torch.device) -> float:
    kl_sum = 0.0
    total = 0
    for start in range(0, len(encoded), batch_size):
        chunk = encoded[start : start + batch_size]
        batch = _to_device(player.collate(chunk), device)
        mask = batch["legal"]
        old = checked_logp(_cast_outputs_fp32(parent_ref(batch)), mask)
        cur = checked_logp(_cast_outputs_fp32(candidate(batch)), mask)
        diff = old.masked_fill(~mask, 0) - cur.masked_fill(~mask, 0)
        per_row = (old.exp() * diff).sum(1).clamp_min(0)
        kl_sum += float(per_row.sum())
        total += len(chunk)
    return kl_sum / max(total, 1)


def train_objective(
    events,
    out_dir,
    *,
    objective,
    parent_path=None,
    epochs=2,
    batch_size=32,
    lr=None,
    kl_limit=0.015,
    seed=7,
    device="cpu",
    bf16=False,
    synthetic=False,
    book=None,
    config=None,
) -> dict:
    """Train bc, value, pair, or ppo from validated events with strict channel separation."""
    require(objective in ("bc", "value", "pair", "ppo"), "unknown objective")
    require(type(epochs) is int and epochs >= 1, "invalid epochs")
    require(type(batch_size) is int and batch_size >= 1, "invalid batch size")
    require(type(synthetic) is bool, "synthetic must be bool")
    require(kl_limit >= 0, "invalid kl_limit")
    if objective == "ppo":
        require(1 <= epochs <= 2 and kl_limit <= 0.015, "invalid ppo update budget")
    lr = lr if lr is not None else (3e-5 if objective == "ppo" else 1e-4)
    require(0 < lr < 1, "bad learning rate")

    events = list(events)
    check_dataset(events)
    dev, use_bf16 = resolve_device(device, bf16=bf16)

    if parent_path is not None:
        parent = _load_parent(parent_path, synthetic=synthetic)
    else:
        parent = player.build_model(seed, **(config or {}))
    parent_digest = digest(parent)

    selector = testing if synthetic else data
    rows, selection = selector.select(events, objective=objective, model=parent_digest)
    if not rows:
        raise ValueError(f"no eligible examples: {selection}")

    encoded = _encode_rows(rows)
    aux_all = observations(rows) if objective == "value" else None

    base_report = dict(
        objective=objective,
        synthetic=synthetic,
        book=book,
        seed=seed,
        epochs=epochs,
        batch_size=batch_size,
        lr=lr,
        kl_limit=kl_limit,
        examples=len(rows),
        data_digest=fingerprint(events),
        initial=parent_digest,
        parent_digest=parent_digest,
        parent_path=str(parent_path) if parent_path is not None else None,
        candidate_digest=None,
        checkpoint_path=None,
        status="skipped",
        reason=None,
        selection=selection,
        history=[],
        device=str(dev),
        bf16=use_bf16,
        scope=f"offline {objective}",
    )

    ppo_fields = None
    if objective == "ppo":
        max_k = max(len(e["legal"]) for e in encoded)
        legal_full = torch.zeros(len(rows), max_k, dtype=torch.bool)
        chosen_full = torch.zeros(len(rows), dtype=torch.long)
        for i, (r, enc) in enumerate(zip(rows, encoded)):
            m = len(enc["legal"])
            legal_full[i, :m] = torch.tensor(enc["legal"], dtype=torch.bool)
            keys = enc["action_keys"]
            key = r["chosen_key"]
            if keys.count(key) != 1 or not enc["legal"][keys.index(key)]:
                raise ValueError("missing or illegal choice")
            chosen_full[i] = keys.index(key)
        ppo_fields = validate_rollout(
            rows,
            parent_digest,
            {"legal": legal_full},
            {"chosen_index": chosen_full},
        )
        if ppo_fields["outcome"].unique().numel() < 2:
            return dict(base_report, status="skipped", reason="no_outcome_contrast")

    parent_ref = deepcopy(parent).to(dev).eval()
    candidate = deepcopy(parent).to(dev).eval()

    if objective == "ppo":
        with torch.no_grad():
            for start in range(0, len(rows), batch_size):
                end = min(start + batch_size, len(rows))
                chunk_rows = rows[start:end]
                chunk_enc = encoded[start:end]
                batch_cpu = player.collate(chunk_enc)
                targets_cpu = _build_targets_from_encoded(
                    chunk_rows, chunk_enc, batch_cpu, "ppo"
                )
                batch = _to_device(batch_cpu, dev)
                mask = batch["legal"]
                out = _cast_outputs_fp32(parent_ref(batch))
                old = checked_logp(out, mask)
                chosen_idx = targets_cpu["chosen_index"].to(dev)
                original = selected(old, mask, chosen_idx)
                expected_logp = ppo_fields["logp"][start:end].to(dev)
                expected_val = ppo_fields["value"][start:end].to(dev)
                require(
                    torch.allclose(original, expected_logp, rtol=1e-5, atol=1e-5),
                    "probability changed",
                )
                require(
                    torch.allclose(
                        out["value_logits"].sigmoid(), expected_val, atol=1e-5
                    ),
                    "value changed",
                )

    opt = torch.optim.AdamW(candidate.parameters(), lr=lr)
    rng = random.Random(seed)
    history = []
    use_plan = bool(objective == "bc" and candidate.config.get("plan", True))
    step_num = 0

    rng_devices = [dev] if dev.type == "cuda" else []
    with torch.random.fork_rng(devices=rng_devices):
        torch.random.default_generator.manual_seed(seed)
        for epoch_idx in range(epochs):
            order = list(range(len(rows)))
            if len(order) > batch_size:
                rng.shuffle(order)
            num_batches = 0
            for start in range(0, len(order), batch_size):
                idx = order[start : start + batch_size]
                chunk_rows = [rows[i] for i in idx]
                chunk_enc = [encoded[i] for i in idx]
                batch_cpu = player.collate(chunk_enc)
                targets_cpu = _build_targets_from_encoded(
                    chunk_rows, chunk_enc, batch_cpu, objective, plan_labels=use_plan
                )
                idx_tensor = torch.tensor(idx, dtype=torch.long)
                if aux_all is not None:
                    targets_cpu["aux"] = aux_all["aux"][idx_tensor]
                    targets_cpu["aux_mask"] = aux_all["aux_mask"][idx_tensor]
                if ppo_fields is not None:
                    targets_cpu["advantage"] = ppo_fields["advantage"][idx_tensor]
                    targets_cpu["logp"] = ppo_fields["logp"][idx_tensor]
                    targets_cpu["outcome"] = ppo_fields["outcome"][idx_tensor]
                    targets_cpu["weight"] = ppo_fields["weight"][idx_tensor]
                    targets_cpu["value"] = ppo_fields["value"][idx_tensor]

                batch = _to_device(batch_cpu, dev)
                targets = _to_device(targets_cpu, dev)
                mask = batch["legal"]

                with torch.no_grad():
                    old = checked_logp(_cast_outputs_fp32(parent_ref(batch)), mask)

                opt.zero_grad(set_to_none=True)
                with torch.autocast(
                    device_type=dev.type, dtype=torch.bfloat16, enabled=use_bf16
                ):
                    raw_outputs = candidate(batch)
                outputs = _cast_outputs_fp32(raw_outputs)
                result = losses(outputs, targets, objective=objective)
                result["loss"].backward()
                norm = torch.nn.utils.clip_grad_norm_(
                    candidate.parameters(), 0.5, error_if_nonfinite=True
                )
                opt.step()
                step_num += 1
                num_batches += 1

                with torch.no_grad():
                    require(
                        all(torch.isfinite(p).all() for p in candidate.parameters()),
                        "nonfinite parameters",
                    )
                    current = checked_logp(_cast_outputs_fp32(candidate(batch)), mask)
                    diff = old.masked_fill(~mask, 0) - current.masked_fill(~mask, 0)
                    kl = float((old.exp() * diff).sum(1).mean().clamp_min(0))
                    changed = float((old.argmax(1) != current.argmax(1)).float().mean())

                history.append(
                    dict(
                        result["metrics"],
                        epoch=epoch_idx + 1,
                        step=step_num,
                        kl=kl,
                        grad_norm=float(norm),
                        changed=changed,
                    )
                )
                if objective == "ppo" and kl > kl_limit:
                    require(digest(parent) == parent_digest, "parent mutated")
                    return dict(
                        base_report,
                        status="rolled_back",
                        reason="kl_limit",
                        history=history,
                    )

            if objective == "ppo" and num_batches > 1:
                full_kl = _dataset_kl(parent_ref, candidate, encoded, batch_size, dev)
                if full_kl > kl_limit:
                    require(digest(parent) == parent_digest, "parent mutated")
                    return dict(
                        base_report,
                        status="rolled_back",
                        reason="kl_limit",
                        history=history,
                    )

    require(digest(parent) == parent_digest, "parent mutated")
    cand_digest = digest(candidate)
    report = dict(
        base_report,
        status="candidate",
        reason=None,
        candidate_digest=cand_digest,
        history=history,
    )
    _export_and_verify(candidate, report, out_dir)
    return report


def _extract_complete_rollout_episodes(split_events: list[dict]) -> list[list[dict]]:
    groups = defaultdict(list)
    req_counts = defaultdict(int)
    for e in split_events:
        groups[e["meta"]["episode_id"]].append(e)
        req_counts[e.get("result", {}).get("request_id")] += 1
    episodes = []
    for ep in groups.values():
        if any(req_counts[e.get("result", {}).get("request_id")] > 1 for e in ep):
            continue
        ep_sorted = sorted(ep, key=lambda item: item["meta"]["step"])
        if not _complete(ep_sorted):
            continue
        if any(
            e["meta"]["mode"] != "rollout"
            or e["decision"]["source"] != "student"
            or e["meta"].get("forced", False)
            or e["decision"].get("forced", False)
            or e["meta"].get("teacher_calls", 0)
            or e["meta"].get("rule_actions", 0)
            for e in ep_sorted
        ):
            continue
        episodes.append(ep_sorted)
    return episodes


@torch.no_grad()
def calibrate_value(model, events, *, synthetic=False, batch_size=32) -> dict:
    """Evaluate value calibration (Brier, reliability bins) and 10/20/40-turn aux forecasts."""
    events = list(events)
    require(type(synthetic) is bool, "synthetic must be bool")
    check_dataset(events)
    if any(e["meta"].get("synthetic") is not synthetic for e in events):
        raise ValueError("wrong synthetic channel")

    parts = data.partition(events)
    train_eps = _extract_complete_rollout_episodes(parts["train"])
    dev_eps = _extract_complete_rollout_episodes(parts["dev"])
    if not train_eps:
        raise ValueError("no eligible train episodes")
    if not dev_eps:
        raise ValueError("no eligible dev episodes")

    train_base_rate = sum(_win(ep[-1]) for ep in train_eps) / len(train_eps)

    dev_rows = []
    dev_weights = []
    dev_outcomes = []
    for ep in dev_eps:
        outcome = _win(ep[-1])
        ep_weight = 1.0 / (len(dev_eps) * len(ep))
        for e in ep:
            row = _base(e)
            row["outcome"] = outcome
            row["weight"] = ep_weight
            dev_rows.append(row)
            dev_weights.append(ep_weight)
            dev_outcomes.append(outcome)

    dev_encoded = _encode_rows(dev_rows)
    dev_device = next(model.parameters()).device
    was_training = model.training
    model.eval()

    preds = []
    aux_preds_chunks = []
    try:
        for start in range(0, len(dev_rows), batch_size):
            chunk_enc = dev_encoded[start : start + batch_size]
            batch = _to_device(player.collate(chunk_enc), dev_device)
            outputs = _cast_outputs_fp32(model(batch))
            probs = outputs["value_logits"].sigmoid().cpu()
            require(bool(torch.isfinite(probs).all()), "nonfinite value prediction")
            preds.extend(float(p) for p in probs)
            aux_preds_chunks.append(outputs["aux"].cpu())
    finally:
        if was_training:
            model.train()

    aux_preds = torch.cat(aux_preds_chunks, dim=0)

    brier_model = sum(
        w * (p - y) ** 2 for w, p, y in zip(dev_weights, preds, dev_outcomes)
    )
    brier_baseline = sum(
        w * (train_base_rate - y) ** 2 for w, y in zip(dev_weights, dev_outcomes)
    )
    if brier_baseline > 0.0:
        brier_skill_score = 1.0 - (brier_model / brier_baseline)
    else:
        brier_skill_score = 0.0 if brier_model == 0.0 else None

    ep_outcomes = [_win(ep[-1]) for ep in dev_eps]
    dev_wins = sum(1 for y in ep_outcomes if y == 1.0)
    dev_losses = sum(1 for y in ep_outcomes if y == 0.0)
    has_both_classes = dev_wins > 0 and dev_losses > 0
    beats_baseline = bool(brier_model < brier_baseline)

    if not has_both_classes:
        calibrated = False
        reason = "single_outcome_class"
    elif not beats_baseline:
        calibrated = False
        reason = "does_not_beat_baseline"
    else:
        calibrated = True
        reason = None

    # 5 equal-width reliability bins on [0, 1].
    num_bins = 5
    bins_data = [[] for _ in range(num_bins)]
    for w, p, y in zip(dev_weights, preds, dev_outcomes):
        idx = min(int(p * num_bins), num_bins - 1)
        bins_data[idx].append((w, p, y))

    reliability_bins = []
    ece = 0.0
    for b in range(num_bins):
        lower = round(b / num_bins, 2)
        upper = round((b + 1) / num_bins, 2)
        items = bins_data[b]
        if not items:
            reliability_bins.append(
                dict(
                    bin=b,
                    lower=lower,
                    upper=upper,
                    count=0,
                    weight=0.0,
                    mean_pred=None,
                    mean_outcome=None,
                    gap=None,
                )
            )
            continue
        w_sum = sum(w for w, _, _ in items)
        m_pred = sum(w * p for w, p, _ in items) / w_sum
        m_out = sum(w * y for w, _, y in items) / w_sum
        gap = abs(m_pred - m_out)
        ece += w_sum * gap
        reliability_bins.append(
            dict(
                bin=b,
                lower=lower,
                upper=upper,
                count=len(items),
                weight=float(w_sum),
                mean_pred=float(m_pred),
                mean_outcome=float(m_out),
                gap=float(gap),
            )
        )

    # 10 / 20 / 40-turn auxiliary forecast evaluation using forecast.observations.
    obs = observations(dev_rows)
    aux_targets = obs["aux"]
    aux_mask = obs["aux_mask"]

    forecasts = {}
    for j, horizon in enumerate(HORIZONS):
        sq_model = []
        sq_model_paired = []
        sq_persist = []
        for i, row in enumerate(dev_rows):
            cur_vals = row["input"]["state"].get("values", {})
            for k, col in enumerate(COLUMNS):
                if not bool(aux_mask[i, j, k]):
                    continue
                target_val = float(aux_targets[i, j, k])
                pred_val = float(aux_preds[i, j, k])
                err_model = (pred_val - target_val) ** 2
                sq_model.append(err_model)
                if col == "cities_lost_total":
                    persist_val = 0.0
                else:
                    cur = cur_vals.get(col)
                    if cur is None:
                        continue
                    persist_val = float(cur)
                sq_model_paired.append(err_model)
                sq_persist.append((persist_val - target_val) ** 2)

        aux_mse = (sum(sq_model) / len(sq_model)) if sq_model else None
        persist_mse = (sum(sq_persist) / len(sq_persist)) if sq_persist else None
        if sq_model_paired and persist_mse is not None:
            paired_model_mse = sum(sq_model_paired) / len(sq_model_paired)
            beats_persist = bool(paired_model_mse < persist_mse)
        else:
            beats_persist = None

        forecasts[str(horizon)] = dict(
            horizon=horizon,
            count=len(sq_model),
            aux_mse=aux_mse,
            persist_baseline_mse=persist_mse,
            beats_persist=beats_persist,
        )

    return dict(
        synthetic=synthetic,
        model_digest=digest(model),
        train_episodes=len(train_eps),
        dev_episodes=len(dev_eps),
        dev_steps=len(dev_rows),
        dev_wins=dev_wins,
        dev_losses=dev_losses,
        train_base_rate=float(train_base_rate),
        dev_win_rate=float(dev_wins / len(dev_eps)),
        calibrated=calibrated,
        reason=reason,
        beats_baseline=beats_baseline,
        brier_model=float(brier_model),
        brier_baseline=float(brier_baseline),
        brier_skill_score=brier_skill_score,
        ece=float(ece),
        reliability_bins=reliability_bins,
        forecasts=forecasts,
    )


class BranchScheduler:
    """Select divergence points, run controlled A/B pairs and A/A noise checks."""

    def __init__(self, *, early_max_turn=50, mid_max_turn=150):
        require(early_max_turn < mid_max_turn, "invalid stage boundaries")
        self.early_max_turn = early_max_turn
        self.mid_max_turn = mid_max_turn
        self.pair_runs: list[dict] = []
        self.aa_runs: list[dict] = []
        self.events: list[dict] = []

    def _stage(self, turn: int) -> str:
        if turn <= self.early_max_turn:
            return "early"
        if turn <= self.mid_max_turn:
            return "mid"
        return "late"

    @torch.no_grad()
    def select_points(
        self,
        events,
        model,
        *,
        max_points=4,
        min_turn=1,
    ) -> list[dict]:
        """Pick divergence points across distinct episodes and game stages."""
        require(type(max_points) is int and max_points >= 1, "invalid max_points")
        events = list(events)
        check_dataset(events)

        episodes = defaultdict(list)
        for e in events:
            episodes[e["meta"]["episode_id"]].append(e)

        ep_lost = {}
        ep_max_step = {}
        for ep_id, ep_events in episodes.items():
            ordered = sorted(ep_events, key=lambda x: x["meta"]["step"])
            ep_max_step[ep_id] = ordered[-1]["meta"]["step"]
            term = ordered[-1]["result"]["terminal"]
            ep_lost[ep_id] = bool(term is not None and term["outcome"] == "lost")

        device = next(model.parameters()).device
        was_training = model.training
        model.eval()
        candidates = []

        try:
            for e in events:
                turn = e["input"]["state"]["turn"]
                if turn < min_turn:
                    continue
                if sum(a["legal"] for a in e["input"]["actions"]["items"]) < 2:
                    continue
                enc = encode(e["input"])
                if enc.get("status") == "refresh":
                    continue

                batch = _to_device(player.collate([enc]), device)
                outputs = _cast_outputs_fp32(model(batch))
                probs = checked_logp(outputs, batch["legal"])[0].exp().cpu()
                keys = enc["action_keys"]
                legal_indices = [i for i, ok in enumerate(enc["legal"]) if ok]
                ranked = sorted(
                    legal_indices, key=lambda i: (-float(probs[i]), keys[i])
                )
                top1_idx, top2_idx = ranked[0], ranked[1]
                top1_key, top2_key = keys[top1_idx], keys[top2_idx]
                p1, p2 = float(probs[top1_idx]), float(probs[top2_idx])
                margin = p1 - p2

                recorded_key = e["decision"]["key"]
                teacher_key = None
                if e["decision"]["source"] in ("teacher", "human"):
                    teacher_key = recorded_key
                elif isinstance(e["meta"].get("teacher_key"), str):
                    tk = e["meta"]["teacher_key"]
                    if tk in keys and enc["legal"][keys.index(tk)]:
                        teacher_key = tk

                teacher_disagreement = (
                    teacher_key is not None and teacher_key != top1_key
                )
                if teacher_disagreement:
                    base_key = top1_key
                    alt_key = teacher_key
                else:
                    base_key = top1_key
                    alt_key = top2_key

                ep_id = e["meta"]["episode_id"]
                step = e["meta"]["step"]
                pre_failure = bool(
                    ep_lost.get(ep_id, False) and (ep_max_step[ep_id] - step <= 5)
                )

                reasons = []
                if margin < 0.25:
                    reasons.append("low_margin")
                if teacher_disagreement:
                    reasons.append("teacher_disagreement")
                if pre_failure:
                    reasons.append("pre_failure")
                if not reasons:
                    reasons.append("lowest_margin")

                priority = (
                    (1.0 - margin)
                    + (0.75 if teacher_disagreement else 0.0)
                    + (0.5 if pre_failure else 0.0)
                )
                candidates.append(
                    dict(
                        episode_id=ep_id,
                        map_family=e["meta"]["map_family"],
                        environment=e["meta"]["environment"],
                        split=e["meta"]["split"],
                        synthetic=e["meta"]["synthetic"],
                        step=step,
                        turn=turn,
                        stage=self._stage(turn),
                        obs_id=e["input"]["state"]["obs_id"],
                        base_key=base_key,
                        alt_key=alt_key,
                        margin=margin,
                        top1_prob=p1,
                        top2_prob=p2,
                        teacher_disagreement=teacher_disagreement,
                        pre_failure=pre_failure,
                        reasons=reasons,
                        score=float(priority),
                        input=deepcopy(e["input"]),
                    )
                )
        finally:
            if was_training:
                model.train()

        candidates.sort(
            key=lambda c: (-c["score"], c["margin"], c["episode_id"], c["step"])
        )

        selected_points = []
        used_keys = set()
        used_episodes = set()
        used_stages = set()

        def pick(item):
            selected_points.append(item)
            used_keys.add((item["episode_id"], item["step"]))
            used_episodes.add(item["episode_id"])
            used_stages.add(item["stage"])

        # Pass 1: maximize stage coverage (early/mid/late) across distinct episodes.
        for stage in ("early", "mid", "late"):
            if len(selected_points) >= max_points:
                break
            for item in candidates:
                if (
                    item["stage"] == stage
                    and item["episode_id"] not in used_episodes
                    and (item["episode_id"], item["step"]) not in used_keys
                ):
                    pick(item)
                    break

        # Pass 2: fill remaining slots with distinct episodes.
        for item in candidates:
            if len(selected_points) >= max_points:
                break
            if (
                item["episode_id"] not in used_episodes
                and (item["episode_id"], item["step"]) not in used_keys
            ):
                pick(item)

        # Pass 3: if distinct episodes exhausted, prefer uncovered stages then score.
        for item in candidates:
            if len(selected_points) >= max_points:
                break
            if (
                item["stage"] not in used_stages
                and (item["episode_id"], item["step"]) not in used_keys
            ):
                pick(item)

        for item in candidates:
            if len(selected_points) >= max_points:
                break
            if (item["episode_id"], item["step"]) not in used_keys:
                pick(item)

        return selected_points

    def _validate_arm(
        self,
        raw_result,
        *,
        expected_arm: str,
        expected_key: str,
        save_id: str,
        continuation_model: str,
        pair_id: str | None = None,
    ) -> dict:
        events = None
        if isinstance(raw_result, list):
            events = raw_result
            meta_override = {}
        elif isinstance(raw_result, dict):
            events = raw_result.get("events")
            meta_override = raw_result
        else:
            return dict(valid=False, reason="invalid_arm_result", outcome=None, events=[])

        if events is not None:
            if not events:
                return dict(valid=False, reason="empty_arm", outcome=None, events=[])
            if "save_id" in meta_override and meta_override["save_id"] != save_id:
                return dict(valid=False, reason="save_id_mismatch", outcome=None, events=events)
            if meta_override.get("intervention", False):
                return dict(valid=False, reason="intervention", outcome=None, events=events)
            if meta_override.get("recovered", False):
                return dict(valid=False, reason="recovered", outcome=None, events=events)
            ep = sorted(events, key=lambda e: e["meta"]["step"])
            for e in ep:
                if data.validate_event(e):
                    return dict(valid=False, reason="invalid_event", outcome=None, events=ep)
            ep_save = ep[0]["meta"].get("save_id")
            if ep_save != save_id or any(e["meta"].get("save_id") != save_id for e in ep):
                return dict(valid=False, reason="save_id_mismatch", outcome=None, events=ep)
            if any(e["result"]["intervention"] for e in ep):
                return dict(valid=False, reason="intervention", outcome=None, events=ep)
            if any(e["result"]["recovered"] for e in ep):
                return dict(valid=False, reason="recovered", outcome=None, events=ep)
            if not _complete(ep):
                return dict(valid=False, reason="incomplete_arm", outcome=None, events=ep)
            if ep[0]["decision"]["key"] != expected_key:
                return dict(valid=False, reason="action_mismatch", outcome=None, events=ep)
            if ep[0]["meta"].get("mode") != "branch":
                return dict(valid=False, reason="wrong_mode", outcome=None, events=ep)
            if ep[0]["meta"].get("arm") != expected_arm:
                return dict(valid=False, reason="arm_mismatch", outcome=None, events=ep)
            if pair_id is not None and ep[0]["meta"].get("pair_id") != pair_id:
                return dict(valid=False, reason="pair_id_mismatch", outcome=None, events=ep)
            if ep[0]["meta"].get("continuation_model") != continuation_model:
                return dict(valid=False, reason="continuation_mismatch", outcome=None, events=ep)
            if any(
                e["meta"].get("arm") != expected_arm
                or e["meta"].get("continuation_model") != continuation_model
                or (pair_id is not None and e["meta"].get("pair_id") != pair_id)
                for e in ep
            ):
                return dict(valid=False, reason="changed_pair", outcome=None, events=ep)
            if any(
                e["meta"]["model"] != continuation_model
                or e["decision"]["source"] != "student"
                for e in ep[1:]
            ):
                return dict(valid=False, reason="changed_continuation", outcome=None, events=ep)
            term = ep[-1]["result"]["terminal"]
            return dict(
                valid=True,
                reason="ok",
                outcome=term["outcome"],
                evidence_id=term["evidence_id"],
                episode_id=ep[0]["meta"]["episode_id"],
                events=ep,
            )

        # Lightweight dict arm result (without full event list).
        if meta_override.get("save_id") != save_id:
            return dict(valid=False, reason="save_id_mismatch", outcome=None, events=[])
        if meta_override.get("intervention", False):
            return dict(valid=False, reason="intervention", outcome=None, events=[])
        if meta_override.get("recovered", False):
            return dict(valid=False, reason="recovered", outcome=None, events=[])
        if meta_override.get("action_key", expected_key) != expected_key:
            return dict(valid=False, reason="action_mismatch", outcome=None, events=[])
        outcome = meta_override.get("outcome")
        completed = meta_override.get("completed", outcome in ("won", "lost"))
        if not completed or outcome not in ("won", "lost"):
            return dict(valid=False, reason="incomplete_arm", outcome=None, events=[])
        return dict(
            valid=True,
            reason="ok",
            outcome=outcome,
            evidence_id=meta_override.get("evidence_id"),
            episode_id=meta_override.get("episode_id"),
            events=[],
        )

    def run_pair(
        self,
        point,
        *,
        save_id,
        continuation_model,
        run_arm_fn,
        pair_id=None,
        reverse_order=False,
    ) -> dict:
        """Run Arm A and Arm B from the identical save_id and emit pair events only on outcome contrast."""
        require(isinstance(save_id, str) and bool(save_id), "missing save_id")
        require(
            isinstance(continuation_model, str) and bool(continuation_model),
            "missing continuation_model",
        )
        require(
            point["base_key"] != point["alt_key"],
            "identical base_key and alt_key",
        )
        pair_id = pair_id or (
            f"pair-{len(self.pair_runs) + 1}-{point.get('episode_id', 'ep')}-{point.get('step', 0)}"
        )
        order = (
            [("B", point["alt_key"]), ("A", point["base_key"])]
            if reverse_order
            else [("A", point["base_key"]), ("B", point["alt_key"])]
        )

        raw = {}
        for arm, action_key in order:
            raw[arm] = run_arm_fn(
                point=point,
                arm=arm,
                action_key=action_key,
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=pair_id,
            )

        val_a = self._validate_arm(
            raw["A"],
            expected_arm="A",
            expected_key=point["base_key"],
            save_id=save_id,
            continuation_model=continuation_model,
            pair_id=pair_id,
        )
        val_b = self._validate_arm(
            raw["B"],
            expected_arm="B",
            expected_key=point["alt_key"],
            save_id=save_id,
            continuation_model=continuation_model,
            pair_id=pair_id,
        )

        valid = False
        preference = None
        preference_events = []
        reason = "ok"

        if not val_a["valid"]:
            reason = val_a["reason"]
        elif not val_b["valid"]:
            reason = val_b["reason"]
        elif (
            val_a.get("evidence_id") is not None
            and val_a.get("evidence_id") == val_b.get("evidence_id")
        ):
            reason = "duplicate_terminal_evidence"
        elif (
            val_a["events"]
            and val_b["events"]
            and (
                val_a["episode_id"] == val_b["episode_id"]
                or val_a["events"][0]["input"] != val_b["events"][0]["input"]
                or val_a["events"][0]["meta"]["step"] != val_b["events"][0]["meta"]["step"]
            )
        ):
            reason = "different_start"
        else:
            valid = True
            if val_a["outcome"] == val_b["outcome"]:
                reason = "same_outcome"
            else:
                if val_a["events"] and val_b["events"]:
                    pair_row, pair_reason = _pair([val_a["events"], val_b["events"]])
                    if pair_row is None:
                        valid = False
                        reason = pair_reason
                    else:
                        winner = "A" if val_a["outcome"] == "won" else "B"
                        preference = dict(
                            pair_id=pair_id,
                            save_id=save_id,
                            winner=winner,
                            chosen_key=pair_row["chosen_key"],
                            other_key=pair_row["other_key"],
                            outcome_a=val_a["outcome"],
                            outcome_b=val_b["outcome"],
                        )
                        preference_events = list(val_a["events"]) + list(val_b["events"])
                        self.events.extend(preference_events)
                else:
                    winner = "A" if val_a["outcome"] == "won" else "B"
                    chosen_key = point["base_key"] if winner == "A" else point["alt_key"]
                    other_key = point["alt_key"] if winner == "A" else point["base_key"]
                    preference = dict(
                        pair_id=pair_id,
                        save_id=save_id,
                        winner=winner,
                        chosen_key=chosen_key,
                        other_key=other_key,
                        outcome_a=val_a["outcome"],
                        outcome_b=val_b["outcome"],
                    )

        record = dict(
            pair_id=pair_id,
            save_id=save_id,
            continuation_model=continuation_model,
            reverse_order=bool(reverse_order),
            execution_order=[arm for arm, _ in order],
            valid=valid,
            outcome_a=val_a["outcome"],
            outcome_b=val_b["outcome"],
            preference=preference,
            reason=reason,
            events=preference_events,
        )
        self.pair_runs.append(record)
        return record

    def run_aa_noise(
        self,
        point,
        *,
        save_id,
        continuation_model,
        run_arm_fn,
        repeats=2,
    ) -> dict:
        """Run A/A identical-first-step repeats to measure stochasticity flip rate."""
        require(type(repeats) is int and repeats >= 2, "repeats must be >= 2")
        require(isinstance(save_id, str) and bool(save_id), "missing save_id")
        require(
            isinstance(continuation_model, str) and bool(continuation_model),
            "missing continuation_model",
        )
        aa_id = f"aa-{len(self.aa_runs) + 1}"
        valid_outcomes = []
        invalid_reasons = []
        for idx in range(repeats):
            rep_pair_id = f"{aa_id}-rep-{idx}"
            raw = run_arm_fn(
                point=point,
                arm="A",
                action_key=point["base_key"],
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=rep_pair_id,
            )
            checked = self._validate_arm(
                raw,
                expected_arm="A",
                expected_key=point["base_key"],
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=rep_pair_id,
            )
            if checked["valid"]:
                valid_outcomes.append(checked["outcome"])
            else:
                invalid_reasons.append(checked["reason"])

        total_pairs = len(valid_outcomes) * (len(valid_outcomes) - 1) // 2
        flips = 0
        for i in range(len(valid_outcomes)):
            for j in range(i + 1, len(valid_outcomes)):
                if valid_outcomes[i] != valid_outcomes[j]:
                    flips += 1
        flip_rate = (flips / total_pairs) if total_pairs > 0 else None
        record = dict(
            aa_id=aa_id,
            save_id=save_id,
            continuation_model=continuation_model,
            action_key=point["base_key"],
            repeats=repeats,
            valid_runs=len(valid_outcomes),
            outcomes=valid_outcomes,
            flips=flips,
            total_pairs=total_pairs,
            flipped=bool(len(set(valid_outcomes)) > 1),
            flip_rate=flip_rate,
            invalid_reasons=invalid_reasons,
        )
        self.aa_runs.append(record)
        return record

    def summary(self) -> dict:
        """Summarize branch attempts, validity, effective preferences, A/A noise, and emitted events."""
        attempted = len(self.pair_runs)
        valid_pairs = sum(1 for r in self.pair_runs if r["valid"])
        effective_preferences = sum(1 for r in self.pair_runs if r["preference"] is not None)
        total_aa_pairs = sum(r["total_pairs"] for r in self.aa_runs)
        total_aa_flips = sum(r["flips"] for r in self.aa_runs)
        aa_flip_rate = (total_aa_flips / total_aa_pairs) if total_aa_pairs > 0 else None
        return dict(
            attempted=attempted,
            valid_pairs=valid_pairs,
            effective_preferences=effective_preferences,
            aa_runs=len(self.aa_runs),
            aa_flip_rate=aa_flip_rate,
            events=list(self.events),
        )


def _call_collect_rollouts(fn, parent, n_games: int, batch_index: int, seed: int):
    sig = inspect.signature(fn)
    params = list(sig.parameters.values())
    has_varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params)
    pos_params = [
        p
        for p in params
        if p.kind
        in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        )
    ]
    if has_varargs or len(pos_params) >= 4:
        return fn(parent, n_games, batch_index, seed)
    if len(pos_params) == 3:
        return fn(parent, n_games, batch_index)
    if len(pos_params) == 2:
        return fn(parent, n_games)
    return fn(
        parent=parent,
        n_games=n_games,
        batch_index=batch_index,
        seed=seed,
    )


class PPOLoop:
    """On-policy PPO rollout collection loop with outcome-contrast gating and KL rollback."""

    def run_cycle(
        self,
        parent_path,
        out_dir,
        *,
        collect_rollouts_fn,
        batch_games=8,
        max_no_contrast_games=20,
        epochs=2,
        batch_size=32,
        lr=3e-5,
        kl_limit=0.015,
        seed=7,
        device="cpu",
        bf16=False,
        synthetic=False,
        book=None,
    ) -> dict:
        require(type(batch_games) is int and batch_games >= 1, "invalid batch_games")
        require(
            type(max_no_contrast_games) is int and max_no_contrast_games >= 1,
            "invalid max_no_contrast_games",
        )
        require(type(synthetic) is bool, "synthetic must be bool")

        parent = _load_parent(parent_path, synthetic=synthetic)
        parent_digest = digest(parent)
        selector = testing if synthetic else data

        collected_events: list[dict] = []
        seen_episodes: set[str] = set()
        games_collected = 0
        batches = 0
        ep_outcomes: dict[str, float] = {}
        wins = 0
        losses = 0

        while games_collected < max_no_contrast_games:
            to_collect = min(batch_games, max_no_contrast_games - games_collected)
            new_events = list(
                _call_collect_rollouts(
                    collect_rollouts_fn,
                    parent,
                    to_collect,
                    batches,
                    seed + batches,
                )
            )
            batches += 1
            if not new_events:
                break
            new_eps = {e["meta"]["episode_id"] for e in new_events}
            if new_eps & seen_episodes:
                raise ValueError("duplicate episode_id across rollout batches")
            seen_episodes.update(new_eps)
            collected_events.extend(new_events)
            games_collected += len(new_eps)

            check_dataset(collected_events)
            rows, _ = selector.select(
                collected_events, objective="ppo", model=parent_digest
            )
            ep_outcomes = {r["episode_id"]: r["outcome"] for r in rows}
            wins = sum(1 for v in ep_outcomes.values() if v == 1.0)
            losses = sum(1 for v in ep_outcomes.values() if v == 0.0)
            if wins > 0 and losses > 0:
                break

        if wins == 0 or losses == 0:
            return dict(
                status="stopped_no_contrast",
                reason="no_outcome_contrast",
                synthetic=synthetic,
                parent_path=str(parent_path),
                parent_digest=parent_digest,
                candidate_digest=None,
                checkpoint_path=None,
                batches=batches,
                games_collected=games_collected,
                eligible_episodes=len(ep_outcomes),
                wins=wins,
                losses=losses,
                max_no_contrast_games=max_no_contrast_games,
                batch_games=batch_games,
                training=None,
            )

        training_report = train_objective(
            collected_events,
            out_dir,
            objective="ppo",
            parent_path=parent_path,
            epochs=epochs,
            batch_size=batch_size,
            lr=lr,
            kl_limit=kl_limit,
            seed=seed,
            device=device,
            bf16=bf16,
            synthetic=synthetic,
            book=book,
        )
        return dict(
            status=training_report["status"],
            reason=training_report.get("reason"),
            synthetic=synthetic,
            parent_path=str(parent_path),
            parent_digest=parent_digest,
            candidate_digest=training_report.get("candidate_digest"),
            checkpoint_path=training_report.get("checkpoint_path"),
            batches=batches,
            games_collected=games_collected,
            eligible_episodes=len(ep_outcomes),
            wins=wins,
            losses=losses,
            max_no_contrast_games=max_no_contrast_games,
            batch_games=batch_games,
            training=training_report,
        )


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    pos = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return sorted_vals[lo]
    frac = pos - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


@torch.no_grad()
def benchmark_inference(
    model,
    encoded_samples,
    *,
    iterations=1000,
    device="cpu",
) -> dict:
    """Measure local decide() wall-clock latency distribution across encoded samples."""
    samples = list(encoded_samples)
    require(bool(samples), "empty encoded_samples")
    require(
        not any(s.get("status") == "refresh" for s in samples),
        "incomplete observation",
    )
    require(type(iterations) is int and iterations >= 1, "invalid iterations")
    dev, _ = resolve_device(device, bf16=False)

    bench_model = deepcopy(model).to(dev).eval()
    warmup = min(5, iterations)
    for i in range(warmup):
        player.decide(bench_model, samples[i % len(samples)], sample=False, seed=0)

    latencies_ms = []
    for i in range(iterations):
        sample = samples[i % len(samples)]
        if dev.type == "cuda":
            torch.cuda.synchronize(dev)
        start = time.perf_counter()
        player.decide(bench_model, sample, sample=False, seed=0)
        if dev.type == "cuda":
            torch.cuda.synchronize(dev)
        latencies_ms.append((time.perf_counter() - start) * 1000.0)

    latencies_ms.sort()
    mean_ms = sum(latencies_ms) / len(latencies_ms)
    p50_ms = _percentile(latencies_ms, 50.0)
    p95_ms = _percentile(latencies_ms, 95.0)
    p99_ms = _percentile(latencies_ms, 99.0)
    return dict(
        iterations=iterations,
        samples=len(samples),
        device=str(dev),
        mean_ms=float(mean_ms),
        p50_ms=float(p50_ms),
        p95_ms=float(p95_ms),
        p99_ms=float(p99_ms),
        min_ms=float(latencies_ms[0]),
        max_ms=float(latencies_ms[-1]),
        meets_250ms_target=bool(p95_ms <= 250.0),
    )
